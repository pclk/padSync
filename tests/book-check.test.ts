import { describe, expect, it, vi } from "vitest";
import "../bridge/pipeline";
import { checkCuttings, cuttingsKey, readBoxes, type CuttingTools, type Picked } from "../bridge/book-check";
import type { AgentTask } from "../bridge/pipeline";
import type { BookPick, Box } from "../bridge/textbook";

// Looking over what was cut from a textbook before a student sees it (bridge/book-check.ts).

const box = (page: number, y0 = 0.1, y1 = 0.3): Box => ({ page, x0: 0.05, y0, x1: 0.95, y1 });
const pick = (title: string, kind: BookPick["kind"] = "example"): BookPick => ({ concept: "C1", kind, title, section: "1.1", from: [{ page: 15, a: 0, b: 1 }] });
const lines = new Map([14, 15, 16, 190].map((p) => [p, [{ t: `Line on page ${p}`, x0: 0.1, y0: 0.1, x1: 0.9, y1: 0.12 }]]));

function setup(parts: Picked[], replies: ((task: Parameters<AgentTask>[0]) => unknown)[]) {
  const tools = {
    pictures: vi.fn<CuttingTools["pictures"]>(async (boxes) => boxes.map((b) => Buffer.from(JSON.stringify(b)))),
    sheets: vi.fn<CuttingTools["sheets"]>(async (some) => some.map((p) => Buffer.from(p.label))),
    ruled: vi.fn<CuttingTools["ruled"]>(async (pages) => pages.map((p) => Buffer.from(String(p.page)))),
  };
  const agent = vi.fn(async (task: Parameters<AgentTask>[0]) => replies.shift()!(task));
  const run = (derive = false) => checkCuttings({ parts, derive, concepts: [{ id: "C1", label: "Vectors", taught: "Arrows" }], lines, tools, agent, label: "Week 1" });
  return { tools, agent, run };
}

describe("looking over the textbook's cuttings", () => {
  const practice = { pick: pick("Dot products", "practice"), images: [box(15)], answers: [box(190)], answerPages: [190] };
  const odd = ["19(a)", "19(b)", "19(c)", "19(d)"], even = odd.map(id => id.replace("19", "20"));
  const all = [...odd, ...even];
  const look = (exercises: string[], answers: string[], extra = {}) => ({ parts: { p1: { complete: true, exercises, answers, ...extra } } });
  const draft = { parts: { p1: even.map(id => ({ id, text: "Working for " + id })) } };
  const review = { parts: { p1: { exercises: all, accept: even } }, reject: [] };
  const smaller = { parts: { p1: { pictures: [{ page: 15, box: [0.05, 0.1, 0.95, 0.2] }] } } };

  it("derives only 20(a–d) and requires a separate review of the original sheet", async () => {
    const t = setup([practice], [() => look(all, odd), () => draft, () => review]);
    const [result] = await t.run(true);
    expect(result.practice).toEqual({ exercises: all, supplied: odd, derived: draft.parts.p1 });
    const calls = t.agent.mock.calls.map(([task]) => task);
    expect(calls.map(t => t.phase)).toEqual(["check", "write", "check"]);
    expect(JSON.parse(String(calls[1].files["practice.json"]))[0].missing).toEqual(even);
    expect(calls[2].files["p1.jpg"]).toEqual(calls[0].files["p1.jpg"]);
    expect(cuttingsKey("f", [practice], true)).not.toEqual(cuttingsKey("f", [practice], false));
  });

  it("visually confirms additional matches on the section's key pages before solving", async () => {
    const t = setup([practice], [
      () => look(all, odd, { more: [{ page: 190, a: 0, b: 0 }, { page: 16, a: 0, b: 0 }] }),
      () => look(all, all),
    ]);
    const [result] = await t.run(true);
    expect(result.practice).toEqual({ exercises: all, supplied: all, derived: [] });
    expect(result.answers.map(a => a.page)).toEqual([190, 190]);
    expect(t.agent.mock.calls.map(([task]) => task.outFile)).toEqual(["looked.json", "looked.json"]);
  });

  it.each([{}, { parts: { p1: { ...review.parts.p1, accept: even.slice(1) } }, reject: [] },
    { ...review, reject: ["p1"] }, { parts: { p1: { exercises: [...all, "21"], accept: even } }, reject: [] }
  ])("recuts and checks just 19 for an inconclusive or conflicting verdict %j", async verdict => {
    const t = setup([practice], [() => look(all, odd), () => draft, () => verdict, () => smaller, () => look(odd, odd)]);
    const [result] = await t.run(true);
    expect(result.practice).toEqual({ exercises: odd, supplied: odd, derived: [] });
    expect(result.images).toEqual([box(15, 0.1, 0.2)]);
    expect(t.agent.mock.calls[3][0].prompt(".")).toContain(odd.join(", "));
  });

  it("rejects an unchanged fallback, missing inventories, mixed parent IDs and mismatched keys", async () => {
    const t = setup([practice], [() => look(all, odd), () => smaller, () => look(all, odd)]);
    expect((await t.run())[0].left).toBeTruthy();
    expect(t.agent.mock.calls.map(([task]) => task.phase)).toEqual(["check", "check", "check"]);
    for (const bad of [{ parts: { p1: {} } }, look(["19", ...odd], ["19"]), look(["28"], ["29"]),
      look(["27"], ["27"], { problems: [{ kind: "mismatch", picture: "A1", what: "Different unknowns" }] })]) {
      const test = setup([practice], [() => bad, () => ({ reject: [{key:"p1",why:"No matching key"}] })]);
      const [r] = await test.run();
      expect(r.left).toBeTruthy();
      expect(r.answers).toEqual([]);
    }
  });

  it("requires an answer to each subpart even for a single exercise or an empty key", async () => {
    const t = setup([{...practice,answers:[]}], [() => look(even, []), () => draft,
      () => ({ parts: { p1: { exercises: even, accept: even } }, reject: [] })]);
    expect((await t.run(true))[0].practice?.derived).toEqual(draft.parts.p1);
    const missing = setup([practice], [() => look(even, even.slice(0, 2)), () => draft]);
    expect((await missing.run(true))[0].left).toBeTruthy();
    expect(missing.agent).toHaveBeenCalledTimes(2);
  });

  it("shows a sheet per part, and leaves whole ones as they were cut", async () => {
    const parts = [{ pick: pick("A"), images: [box(15)], answers: [] }, { pick: pick("B", "practice"), images: [box(15, 0.4, 0.5), box(16)], answers: [box(190)] }];
    const t = setup(parts, [() => ({ parts: { p1: { beyond: true }, p2: { beyond: true, complete: true, exercises: odd, answers: odd } }, reject: [] })]);
    // Only exercises can be beyond the lesson: a definition or a proof already says what it is.
    expect(await t.run()).toEqual([{ images: parts[0].images, answers: [] }, { images: parts[1].images, answers: parts[1].answers, practice: { exercises: odd, supplied: odd, derived: [] }, beyond: true }]);
    expect(t.agent).toHaveBeenCalledTimes(1);
    expect(t.tools.sheets.mock.calls[0][0].map((p) => [p.label, p.pictures.map((x) => x.label)])).toEqual([["p1", ["1"]], ["p2", ["1", "2", "A1"]]]);
    const task = t.agent.mock.calls[0][0];
    expect(task).toMatchObject({ phase: "check", images: ["p1.jpg", "p2.jpg"] });
    expect(JSON.parse(String(task.files["parts.json"]))).toMatchObject({ taught: { Vectors: "Arrows" }, parts: [{ part: "p1", title: "A", topic: "Vectors" }, { part: "p2", kind: "practice" }] });
  });

  it("has a faulty one cut again with its pages in view, and looks at that one once more", async () => {
    const parts = [{ pick: pick("A"), images: [box(15)], answers: [] }, { pick: pick("B"), images: [box(15, 0.4, 0.5)], answers: [] }];
    const t = setup(parts, [
      () => ({ parts: { p1: {}, p2: { problems: [{ picture: "1", kind: "cut", what: "stops mid-sentence" }, { kind: "ugly" }] } }, reject: [] }),
      () => ({ parts: { p2: { pictures: [{ page: 15, box: [0.05, 0.4, 0.95, 0.9] }, { page: 16, box: [0.05, 0.08, 0.95, 0.2] }] } }, reject: [] }),
      () => ({ parts: { p2: {} }, reject: [] }),
    ]);
    const [a, b] = await t.run();
    expect(a.images).toEqual(parts[0].images);
    expect(b).toEqual({ images: [{ page: 15, x0: 0.05, y0: 0.4, x1: 0.95, y1: 0.9 }, { page: 16, x0: 0.05, y0: 0.08, x1: 0.95, y1: 0.2 }], answers: [] });
    // What is missing can be over the page or before it.
    expect(t.tools.ruled.mock.calls[0][0].map((p) => p.page)).toEqual([14, 15, 16]);
    const recut = JSON.parse(String(t.agent.mock.calls[1][0].files["recut.json"]));
    expect(recut.parts).toMatchObject([{ part: "p2", pictures: [{ page: 15, box: [0.05, 0.4, 0.95, 0.5] }], problems: [{ kind: "cut", what: "stops mid-sentence" }] }]);
    expect(t.agent.mock.calls[2][0].images).toEqual(["p2.jpg"]);
  });

  it("leaves out one that can't be made whole, but not one that is only untidy", async () => {
    const parts = ["cut", "stray"].map((title) => ({ pick: pick(title), images: [box(15)], answers: [] }));
    const faults = () => ({ parts: { p1: { problems: [{ picture: "1", kind: "cut", what: "a matrix is sliced" }] }, p2: { problems: [{ picture: "1", kind: "stray", what: "the next column" }] } }, reject: [] });
    const t = setup(parts, [faults, () => ({ parts: { p2: { pictures: [{ page: 99, box: [0, 0, 1, 1] }] } }, reject: [{ key: "p1", why: "it isn't on these pages" }] })]);
    expect(await t.run()).toEqual([{ images: parts[0].images, answers: [], left: "it isn't on these pages" }, { images: parts[1].images, answers: [] }]);
    // Cut again twice at most.
    const again = () => ({ parts: { p1: { pictures: [{ page: 15, box: [0, 0.1, 1, 0.4] }] } }, reject: [] }), still = () => ({ parts: { p1: { problems: [{ picture: "1", kind: "cut", what: "still sliced" }] } }, reject: [] });
    const stubborn = setup([parts[0]], [still, again, still, again, still]);
    expect((await stubborn.run())[0].left).toBe("still sliced");
    expect(stubborn.agent).toHaveBeenCalledTimes(5);
  });

  it("asks again about a part the answer forgot, and only takes boxes on pages it showed", async () => {
    const parts = ["A", "B"].map((title) => ({ pick: pick(title), images: [box(15)], answers: [] }));
    const t = setup(parts, [() => ({ parts: { p1: {} }, reject: [] }), () => ({ parts: { p2: {} }, reject: [] })]);
    await t.run();
    expect(t.agent.mock.calls[1][0].images).toEqual(["p2.jpg"]);
    await expect(setup(parts, [() => ({ parts: {}, reject: [] })]).run()).rejects.toThrow("no part was looked at");
    const pages = new Set([15]);
    expect(readBoxes([{ page: 15, box: [0.1, 0.1, 0.9, 0.2] }], pages)).toEqual([{ page: 15, x0: 0.1, y0: 0.1, x1: 0.9, y1: 0.2 }]);
    for (const bad of [{ page: 16, box: [0.1, 0.1, 0.9, 0.2] }, { page: 15, box: [0.9, 0.1, 0.1, 0.2] }, { page: 15, box: [0.1, 0.1, 1.2, 0.2] }, { page: 15, box: [0.1, 0.1] }]) expect(readBoxes([bad], pages)).toBeUndefined();
    expect(cuttingsKey("f", parts)).not.toBe(cuttingsKey("f", [parts[0], { ...parts[1], images: [box(16)] }]));
  });
});
