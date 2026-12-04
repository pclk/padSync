// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildQueue, cardStates, liveCards } from "@/lib/cards";
import { db } from "@/lib/db";
import { approveCard, collectMistakeDrafts, discardDraft, keepDraft, MAX_CROP_SRC, MISTAKE_QUESTION, parseMistakeDraft, selectedInk, startMistakeCard } from "@/lib/mistake-cards";
import { createNotebook, liveSections, newEntity, putEntities, setDeleted } from "@/lib/store";
import { inView } from "@/components/cards/ApprovalQueue";
import type { StrokeData, StrokeEntity } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));
vi.mock("@/lib/native-store", () => ({ nativeStore: () => null }));

// FT-018: Make card on a lassoed mistake — the draft references the selected ink, is editable,
// waits for approval, and enters review once.

const CROP = `data:image/jpeg;base64,${"A".repeat(4000)}`;
const stroke = (nb: string, s: string, x: number) =>
  newEntity<"stroke", StrokeData>("stroke", nb, s, { tool: "pen", color: "#000", size: 2, pts: [x, 100, 0.5, x + 40, 120, 0.5], t0: 0, input: "pen", device: "x" }) as StrokeEntity;

let nb: string, sectionId: string, strokes: StrokeEntity[];
beforeEach(async () => {
  await db.entities.clear();
  nb = await createNotebook("Tutorial 3", [{ kind: "problem", title: "Q1", template: "dots", minHeight: 1000, blocks: [{ type: "markdown", text: "Prove that 3 divides n^3 - n for every integer n." }], solution: "Factor as (n-1)n(n+1)." }]);
  sectionId = (await liveSections(nb))[0].id;
  strokes = [stroke(nb, sectionId, 10), stroke(nb, sectionId, 200), stroke(nb, sectionId, 400)];
  await putEntities(strokes);
});

const job = (status: string, text?: string) => async () => ({ status: 200, job: { status, resultFiles: text ? [{ path: "out/card.json", text }] : [] } });

describe("a card from a handwritten mistake", () => {
  it("is offered only for a selection holding ink", () => {
    expect(selectedInk(null, strokes)).toBeNull();
    expect(selectedInk({ sectionId: "s", ids: new Set(["img-1"]) }, strokes)).toBeNull();
    expect(selectedInk({ sectionId: "s", ids: new Set([strokes[0].id, strokes[2].id, "img-1"]) }, strokes)).toEqual([strokes[0].id, strokes[2].id]);
  });

  it("asks with the crop and the page, and keeps a pending draft pointing at the selected ink", async () => {
    const submit = vi.fn(async (_body: unknown) => ({ id: "job-7" }));
    const section = (await liveSections(nb))[0];
    const id = await startMistakeCard(section, [strokes[0].id, strokes[1].id], { minX: 10, minY: 100, maxX: 240, maxY: 120 }, CROP, { submit, seed: "a" });
    const body = submit.mock.calls[0][0] as unknown as { question: string; files: { path: string; base64?: string; text?: string }[]; sectionId: string };
    expect(body.question).toBe(MISTAKE_QUESTION);
    expect(body.sectionId).toBe(sectionId);
    expect(body.files.map((f) => f.path)).toEqual(["mistake.jpg", "page.txt"]);
    expect(body.files[0].base64).toBe("A".repeat(4000));
    expect(body.files[1].text).toContain("3 divides n^3 - n");
    const [card] = await liveCards(nb);
    expect(card.id).toBe(id);
    expect(card.data).toMatchObject({ status: "pending", drafting: { jobId: "job-7" }, mistakeRef: { notebookId: nb, sectionId, strokeIds: [strokes[0].id, strokes[1].id], cropSrc: CROP } });
    // Nothing to approve while it's drafted, and never in review before approval.
    expect(inView(card, "pending")).toBe(false);
    expect(buildQueue([card], new Map(), Date.now(), 20).queue).toHaveLength(0);
    await expect(startMistakeCard(section, [], { minX: 0, minY: 0, maxX: 1, maxY: 1 }, CROP, { submit })).rejects.toThrow("Select some handwriting");
    await expect(startMistakeCard(section, [strokes[0].id], { minX: 0, minY: 0, maxX: 1, maxY: 1 }, `data:image/jpeg;base64,${"A".repeat(MAX_CROP_SRC)}`, { submit })).rejects.toThrow("too large");
  });

  it("fills the draft when the job is done, editable, and approving twice puts it in review once", async () => {
    const section = (await liveSections(nb))[0];
    const id = await startMistakeCard(section, [strokes[0].id], { minX: 10, minY: 100, maxX: 50, maxY: 120 }, CROP, { submit: async () => ({ id: "job-8" }), seed: "b" });
    expect(await collectMistakeDrafts(job("running"))).toEqual([]);
    const draft = JSON.stringify({ front: "Why does \\(n^3-n\\) being even not show 3 divides it?", back: "Divisibility by 2 says nothing about 3: factor \\((n-1)n(n+1)\\), three consecutive integers.", why: "Tests: which factor gives divisibility by 3." });
    expect(await collectMistakeDrafts(job("done", draft))).toEqual([id]);
    let [card] = await liveCards(nb);
    expect(card.data.drafting).toBeUndefined();
    expect(card.data.front).toMatch(/^Why does/);
    expect(card.data.mistakeRef?.cropSrc).toBe(CROP);
    expect(inView(card, "pending")).toBe(true);
    // Edited, kept for later, then approved twice (a double tap).
    await keepDraft(id, { front: "Why isn't n^3 - n being even enough to show 3 | n^3 - n?" });
    expect(buildQueue(await liveCards(nb), new Map(), Date.now(), 20).queue).toHaveLength(0);
    const [a, b] = await Promise.all([approveCard(id), approveCard(id)]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(await approveCard(id)).toBe(false);
    const cards = await liveCards(nb);
    expect(cards).toHaveLength(1);
    [card] = cards;
    expect(card.data.status).toBe("approved");
    expect(card.data.front).toBe("Why isn't n^3 - n being even enough to show 3 | n^3 - n?");
    const { queue } = buildQueue(cards, await cardStates(nb), Date.now(), 20);
    expect(queue.map((q) => q.card.id)).toEqual([id]);
    // The original page cleaned up: the card still shows the working.
    await setDeleted(strokes.map((s) => s.id), true);
    expect((await liveCards(nb))[0].data.mistakeRef?.cropSrc).toBe(CROP);
  });

  it("lets you write it yourself when the AI couldn't, and discards cleanly", async () => {
    const section = (await liveSections(nb))[0];
    const id = await startMistakeCard(section, [strokes[0].id], { minX: 0, minY: 0, maxX: 1, maxY: 1 }, CROP, { submit: async () => ({ id: "job-9" }), seed: "c" });
    await collectMistakeDrafts(async () => ({ status: 200, job: { status: "error", error: "No model available" } }));
    const [card] = await liveCards(nb);
    expect(card.data.warnings).toEqual(["No model available"]);
    expect(card.data.front).toBeTruthy();
    expect(inView(card, "pending")).toBe(true);
    await discardDraft(id);
    expect(await liveCards(nb)).toHaveLength(0);
  });

  it("reads the model's card, fenced or in a list", () => {
    expect(parseMistakeDraft('```json\n{"front":"F","back":"B","concept":"C5.1"}\n```')).toEqual({ front: "F", back: "B", concept: "C5.1" });
    expect(parseMistakeDraft('{"cards":[{"front":"F","back":"B"}]}')).toEqual({ front: "F", back: "B" });
    expect(parseMistakeDraft('{"front":"F"}')).toBeNull();
    expect(parseMistakeDraft("not json")).toBeNull();
  });
});
