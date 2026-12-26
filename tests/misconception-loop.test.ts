// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { forYouBlock } from "../bridge/pages";
import { applyConceptCards } from "@/lib/concept-cards";
import { newCard, saveCards, liveCards } from "@/lib/cards";
import { db } from "@/lib/db";
import { DAY } from "@/lib/follow-up-schedule";
import { materializeFollowUp, recordFollowUpAttempt, saveFollowUpProblem } from "@/lib/follow-ups";
import { studyOpen } from "@/lib/for-you";
import { markSettled, settledItems } from "@/lib/your-questions";
import { renderHtmlBody, sanitizeHtml } from "@/lib/html-page";
import { buildCourseDifficultyBundle, savePractice } from "@/lib/inferred-practice";
import { applyUpdate, closeItem, conceptOf, courseStudy, getStudy, parseUpdate, studyContext } from "@/lib/study";
import { pendingTools, requestPractice } from "@/lib/study-jobs";
import { createNotebook, liveSections, newEntity, putEntities } from "@/lib/store";
import { applyTransferAssessment, assessTransferAttempt, findPracticeProblem, parseAssessment, saveTransferProblem } from "@/lib/transfer-practice";
import type { FolderEntity, StudyData } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// One misconception from the dialogue that showed it to the check that it stayed corrected
// (docs/developer/11-studying.md, "One misconception, start to finish"). All fixtures are made up,
// and no model is asked: each job's request is caught and its answer written here.

const C = "C2.1";
const WRONG = "Thinks an implication and its converse say the same thing";
let n = 0;
const turns = () => [{ jobId: `turn-${++n}`, threadId: "t1", notebookId: "lesson", sectionId: "s1", at: n }];
const course = async () => (await db.entities.get("L")) as FolderEntity;
const record = async (): Promise<StudyData> => (await getStudy("L", C))!.data;
const recite = (u: Parameters<typeof applyUpdate>[3], at?: number) => applyUpdate("L", C, "recite", u, turns(), at);
const active = (d: StudyData) => (d.followUps ?? []).filter((c) => c.status === "scheduled" || c.status === "ready");
const submit = vi.fn(async (body: unknown) => ({ id: `job-${submit.mock.calls.length}`, body }));
const criteria = ["Doesn't infer the window from the alarm", "Names what would let you infer it"];
const problem = JSON.stringify({
  title: "The alarm", novelDomain: "burglar alarms", prompt: "If a window opens, the alarm rings. It is ringing. What follows?",
  solution: "Nothing about the window: that would use the converse.", transferCriteria: criteria,
});
const verdict = (transferred: string, met: boolean, checked = criteria) => parseAssessment(JSON.stringify({
  transferred, criteriaResults: checked.map(criterion => ({ criterion, met })), feedback: "", newGaps: [],
}))!;

beforeEach(async () => {
  await db.entities.clear();
  await db.events.clear();
  localStorage.clear();
  submit.mockClear();
  await putEntities([
    newEntity("folder", "L", "", { name: "Logic", createdAt: 0, course: { code: "LOGIC", concepts: [{ id: "C2", label: "Statements", week: 2 }, { id: C, label: "Implications", parent: "C2" }] } }, "L"),
    newEntity("notebook", "lesson", "", { title: "Week 2 Lesson", createdAt: 0, folderId: "L", doc: "logic/w02/reference" }, "lesson"),
    newEntity("section", "lesson", "", { order: 0, title: "Implications", blocks: [], template: "plain", createdAt: 0, minHeight: 500, html: { body: "<p>An implication isn't its converse.</p>", css: "", concept: C } }, "s1"),
  ]);
});

describe("a misconception that comes back", () => {
  it("is the same one, open again, and the check waiting on its correction goes", async () => {
    await recite({ gaps: [{ text: WRONG, misconception: true }] }, DAY);
    await recite({ resolved: ["g1"] }, 2 * DAY);
    expect(active(await record())).toHaveLength(1);
    await recite({ gaps: [{ text: `${WRONG}.`, misconception: true }] }, 3 * DAY);
    const d = await record();
    expect(d.gaps).toEqual([{ id: "g1", text: WRONG, misconception: true, at: 3 * DAY }]);
    expect(active(d)).toEqual([]);
  });

  it("is told by its id when the words differ, and one just explained correctly stays closed", async () => {
    await recite({ gaps: [{ text: WRONG, misconception: true }] }, DAY);
    // The reading names it as both: what they ended on counts.
    await recite({ resolved: ["g1"], recurred: ["g1"], gaps: [{ text: WRONG, misconception: true }] }, 2 * DAY);
    expect((await record()).gaps).toEqual([expect.objectContaining({ id: "g1", closedAt: 2 * DAY })]);
    await recite(parseUpdate(JSON.stringify({ recurred: ["g1", "g9"] })), 3 * DAY);
    expect((await record()).gaps.map((g) => [g.id, g.closedAt])).toEqual([["g1", undefined]]);
  });

  it("doesn't take different maths, or another script, for the same words", async () => {
    await recite({ gaps: [{ text: "以为逆命题等价", misconception: true }, { text: "Thinks a < b here" }] }, DAY);
    await recite({ resolved: ["g1", "g2"] }, 2 * DAY);
    await recite({ gaps: [{ text: "不知道什么是集合" }, { text: "Thinks a > b here" }] }, 3 * DAY);
    expect((await record()).gaps.filter((g) => !g.closedAt).map((g) => g.id)).toEqual(["g3", "g4"]);
  });
});

describe("practice on it", () => {
  beforeEach(() => recite({ gaps: [{ text: "No example to hand" }, { text: WRONG, misconception: true }] }, DAY));

  it("is aimed at it, asked for once, and offered until it's tried", async () => {
    expect(await requestPractice("L", C, { submit })).toBeNull();
    const sent = submit.mock.calls[0][0] as { question: string };
    expect(sent.question).toContain(WRONG);
    expect(sent.question).toMatch(/don't name or hint at it/);
    // Pressed again while it's being written: the same job.
    expect(await requestPractice("L", C, { submit })).toBeNull();
    expect(submit).toHaveBeenCalledTimes(1);
    const [job] = pendingTools("L");
    expect(job).toMatchObject({ kind: "transfer", concept: C, gapId: "g2" });

    const id = await saveTransferProblem(await course(), C, problem, job.gapId);
    localStorage.clear();
    const [page] = await liveSections(id);
    expect(page.data.targetGaps).toEqual(["g2"]);
    // Written and not tried: that page, before the course's own and before another is asked for.
    await createNotebook("Tutorial 2", [{ kind: "problem", title: "T2 Q1", template: "dots", minHeight: 800, blocks: [{ type: "markdown", text: "Negate it." }], tags: [C] }], undefined, undefined, undefined, "L");
    expect((await requestPractice("L", C, { submit }))?.sectionId).toBe(page.id);
    expect((await findPracticeProblem("L", C))?.sectionId).toBe(page.id);
    expect(submit).toHaveBeenCalledTimes(1);
    // One you choose yourself is aimed at instead.
    expect(await requestPractice("L", C, { submit, gapId: "g1" })).toBeNull();
    expect((submit.mock.calls[1][0] as { question: string }).question).toContain("No example to hand");
    await closeItem("L", C, "gaps", "g1", true);
    await expect(requestPractice("L", C, { submit, gapId: "g1" })).rejects.toThrow(/resolved/);
  });

  it("requires each of the problem's checkpoints exactly once before accepting a pass", async () => {
    const [page] = await liveSections(await saveTransferProblem(await course(), C, problem, "g2"));
    for (const checked of [[], [criteria[0]], [criteria[0], criteria[0]], [criteria[0], "Unrelated"]]) {
      expect(await applyTransferAssessment("L", page, verdict("full", true, checked), 2 * DAY)).toEqual([]);
    }
    expect((await record()).gaps.find(g => g.id === "g2")?.closedAt).toBeUndefined();
    expect(active(await record())).toHaveLength(0);
    expect(await db.events.where("[sectionId+type]").equals([page.id, "transfer_assessed"]).count()).toBe(0);
    expect(await applyTransferAssessment("L", page, verdict("full", true, [...criteria].reverse()), 3 * DAY)).toEqual([WRONG]);
  });

  it("is marked knowing what's open, so a known mistake isn't recorded again in other words", async () => {
    await closeItem("L", C, "gaps", "g1", true);
    // A problem that wasn't written for a gap: the marker still knows them.
    const [page] = await liveSections(await saveTransferProblem(await course(), C, problem));
    await assessTransferAttempt(page, "png", submit);
    const sent = submit.mock.calls[0][0] as { question: string; files: { path: string; text?: string }[] };
    expect(JSON.parse(sent.files.find((f) => f.path === "known_gaps.json")!.text!)).toEqual([{ id: "g2", text: WRONG }]);
    expect(sent.question).toContain("`recurred`");
    const missed = (recurred: string[]) => ({ ...verdict("none", false), recurred });
    await applyTransferAssessment("L", page, missed(["g2"]), 2 * DAY);
    expect((await record()).gaps.map((g) => g.id)).toEqual(["g1", "g2"]);
    // Missed without showing one of them: that it wasn't carried over is worth recording.
    await applyTransferAssessment("L", page, missed([]), 3 * DAY);
    expect((await record()).gaps).toHaveLength(3);
    // Nothing open: nothing to tell.
    await closeItem("L", C, "gaps", "g2", true);
    await closeItem("L", C, "gaps", (await record()).gaps[2].id, true);
    await assessTransferAttempt(page, "png", submit);
    const later = submit.mock.calls[1][0] as typeof sent;
    expect(later.files.map((f) => f.path)).not.toContain("known_gaps.json");
    expect(later.question).not.toContain("known_gaps.json");
  });

  it("closes it when solved, with one check to come, and isn't offered again", async () => {
    const [page] = await liveSections(await saveTransferProblem(await course(), C, problem, "g2"));
    // Not carried over, nothing new seen: still that one misconception, not a second beside it.
    expect(await applyTransferAssessment("L", page, verdict("none", false), 2 * DAY)).toEqual([]);
    expect((await record()).gaps.map((g) => g.id)).toEqual(["g1", "g2"]);
    // Carried over, but the checkpoint it was written for missed: open.
    expect(await applyTransferAssessment("L", page, verdict("full", false), 2 * DAY)).toEqual([]);
    expect(await applyTransferAssessment("L", page, verdict("full", true), 3 * DAY)).toEqual([WRONG]);
    const d = await record();
    expect(d.gaps.map((g) => [g.id, g.closedAt])).toEqual([["g1", undefined], ["g2", 3 * DAY]]);
    expect(active(d)).toEqual([expect.objectContaining({ gapId: "g2", dueAt: 6 * DAY })]);
    // Worked on paper, so there's no ink on the page: over all the same.
    expect(await findPracticeProblem("L", C)).toBeNull();
    // Reopened later: checking the old attempt again proves nothing new.
    await closeItem("L", C, "gaps", "g2", false);
    expect(await applyTransferAssessment("L", page, verdict("full", true), 9 * DAY)).toEqual([]);
    expect((await record()).gaps[1].closedAt).toBeUndefined();
  });

  it("from your conversations keeps its concept and misconception, and is told what's corrected", async () => {
    await recite({ gaps: [{ text: "Thought a false premise makes it false", misconception: true }] }, DAY);
    await closeItem("L", C, "gaps", "g3", true);
    const threads = { list: async () => ({ threads: [] }), get: async () => ({ turns: [] }) };
    const study = JSON.parse((await buildCourseDifficultyBundle("L", threads as never)).files.find((f) => f.path === "study.json")!.text!);
    expect(study[0].gaps).toEqual([{ id: "g1", text: "No example to hand" }, { id: "g2", text: WRONG, misconception: true }]);
    expect(study[0].corrected).toEqual(["Thought a false premise makes it false"]);

    const made = (p: object) => ({ title: "P", inferredDifficulty: "converse", prompt: "Q", solution: "A", ...p });
    const { notebookId } = await savePractice(await course(), JSON.stringify({ difficulties: [], problems: [made({ concept: "C2.1 Implications", gap: "g2" }), made({ concept: C, gap: "g3" }), made({ concept: "C9.9", gap: "g2" })] }));
    const pages = await liveSections(notebookId!);
    expect(pages.map((s) => [conceptOf(s), s.data.targetGaps])).toEqual([[C, ["g2"]], [C, undefined], [null, undefined]]);
    // Coached as a problem on that concept, with the misconception in hand.
    const file = await studyContext(notebookId!, pages[0].id);
    expect(file!.text).toContain("Problem Coaching");
    expect(file!.text).toContain(`Misconception: ${WRONG}`);
  });
});

describe("the delayed check", () => {
  beforeEach(async () => {
    await recite({ gaps: [{ text: WRONG, misconception: true }] }, DAY);
    await recite({ resolved: ["g1"] }, 2 * DAY);
  });
  const answer = JSON.stringify({ title: "Rain", prompt: "If it rains the road is wet…", solution: "…" });

  it("is recorded once: its page says nothing more after, and isn't practice", async () => {
    const [check] = active(await record());
    await materializeFollowUp("L", C, check.id, submit);
    const { sectionId } = await saveFollowUpProblem(await course(), C, check.id, answer);
    expect((await findPracticeProblem("L", C))?.sectionId).toBe(sectionId);
    const solved = { solved: true, hintsUsed: 0, revealedBeforeSubmit: false };
    expect((await recordFollowUpAttempt("L", C, check.id, { at: 6 * DAY, ...solved }))?.check.status).toBe("passed");
    // The page still has its buttons when it's opened again.
    expect(await recordFollowUpAttempt("L", C, check.id, { at: 7 * DAY, ...solved })).toBeNull();
    expect(active(await record())).toHaveLength(1);
    expect(await findPracticeProblem("L", C)).toBeNull();
  });

  it("doesn't revive a dismissed check when the job ID arrives late", async () => {
    const [check] = active(await record());
    await expect(materializeFollowUp("L", C, check.id, async () => {
      await recite({ recurred: ["g1"] }, 5 * DAY);
      return { id: "late" };
    })).rejects.toThrow(/open again/);
    expect(active(await record())).toHaveLength(0);
  });

  it("isn't made for a misconception that opened again while it was being written", async () => {
    const [check] = active(await record());
    await materializeFollowUp("L", C, check.id, submit);
    await recite({ recurred: ["g1"] }, 5 * DAY);
    await expect(saveFollowUpProblem(await course(), C, check.id, answer)).rejects.toThrow(/open again/);
    await expect(materializeFollowUp("L", C, check.id, submit)).rejects.toThrow(/open again/);
    expect(submit).toHaveBeenCalledTimes(1);
    expect((await courseStudy("L")).length).toBe(1);
    expect((await db.entities.toArray()).filter((e) => e.kind === "notebook").map((e) => e.id)).toEqual(["lesson"]);
  });
});

describe("cards on it", () => {
  it("aren't proposed again once you have one or turned one down", async () => {
    const front = "Does \\(P \\to Q\\) give \\(Q \\to P\\)?";
    await createNotebook("Mistakes", [], undefined, undefined, undefined, "L");
    const other = (await db.entities.toArray()).find((e) => e.kind === "notebook" && e.id !== "lesson")!;
    await saveCards([
      newCard("lesson", "s1", { status: "excluded", front, back: "No.", concept: C }, "declined"),
      newCard(other.id, "", { status: "approved", front: "What is the {{c1::converse}} of an implication?", back: "", concept: C }, "elsewhere"),
    ]);
    const job = { id: "j", mode: "make" as const, notebook: "lesson", section: "s1", concept: C, versions: {}, at: 0 };
    const cards = [front.replace("Does", "does"), "What is the converse of an implication?", "When is \\(P \\to Q\\) false?", "When is \\(P \\to Q\\) false?"].map((f) => ({ type: "basic", front: f, back: "B", concept: C }));
    expect(await applyConceptCards(job, JSON.stringify({ cards }))).toBe(1);
    const live = await liveCards("lesson");
    expect(live.map((c) => [c.data.front, c.data.status])).toEqual([[front, "excluded"], ["When is \\(P \\to Q\\) false?", "pending"]]);
  });
});

describe("For you on the Lesson", () => {
  it("strikes what's settled since it was written, without changing a word of it", async () => {
    await recite({ gaps: [{ text: WRONG, misconception: true }], questions: ["Is a vacuous truth true?"] }, DAY);
    const root = document.createElement("div");
    // The Mac's own block, through the page's sanitiser.
    const block = forYouBlock({ concept: C, basis: [{ kind: "misconception", text: WRONG, at: 2 }, { kind: "question", text: "Is a vacuous truth true?", at: 1 }], body: [{ t: "say", text: "Look again.", cite: [] }], recall: [] } as never, { units: new Map() } as never);
    root.innerHTML = renderHtmlBody(sanitizeHtml(block));
    const text = root.textContent;
    const struck = () => [...root.querySelectorAll(".basis li")].map((li) => li.hasAttribute("data-settled"));
    markSettled(root, settledItems(await record()));
    expect(struck()).toEqual([false, false]);
    await closeItem("L", C, "gaps", "g1", true);
    expect(studyOpen(await courseStudy("L"))[C].gaps).toEqual([]);
    markSettled(root, settledItems(await record()));
    expect(struck()).toEqual([true, false]);
    expect(root.querySelector("aside")!.hasAttribute("data-settled")).toBe(false);
    await closeItem("L", C, "questions", "q1", true);
    markSettled(root, settledItems(await record()));
    expect(root.querySelector("aside")!.hasAttribute("data-settled")).toBe(true);
    // Reopened: said again.
    await closeItem("L", C, "gaps", "g1", false);
    markSettled(root, settledItems(await record()));
    expect(struck()).toEqual([false, true]);
    expect(root.textContent).toBe(text);
  });
});
