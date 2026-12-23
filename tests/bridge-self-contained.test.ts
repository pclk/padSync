import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { text } from "../bridge/compose";
import { sendPictures } from "../bridge/lib";
import { missingLine, type PageContext } from "../bridge/pages";
import { inlinePictures, PICTURE_REF, RunPictures, type SentPicture } from "../bridge/pictures";
import { needsPicture, selfContained, sendsElsewhere } from "../bridge/self-contained";

// A study page holds what it talks about (docs/developer/10-courses-and-pipeline.md, "Nothing to look up"): its
// words never send the student elsewhere, and its pictures are never left out to fit.

describe("words that send the student elsewhere", () => {
  it("removes references in prose while preserving identical text in a program", () => {
    const program = "~~~python\nprint('(see slide 14)')\n~~~";
    expect(selfContained("See slide 14.\n" + program + "\nDone (see slide 14).")).toBe(program + "\nDone.");
  });

  it.each([
    "See slide 14.", "Refer to the textbook for the proof.", "For the full proof, see the lecture notes.", "Ask your tutor about this.",
    "The Reference has the answer.", "The Lesson has the answer.", "You should read chapter 3 first.", "Look at the original slide.",
  ])("finds %j", (s) => expect(sendsElsewhere(s)).toBe(true));

  it.each([
    "The slides define a vector by its length and direction.", "Look at the sign of the determinant.", "The book of the dead.", "Read the matrix row by row.",
    "Open sets are unions of balls.", "Check that the page is a plane.", "Turn to face the arrow.",
  ])("leaves %j", (s) => expect(sendsElsewhere(s)).toBe(false));

  it("takes them out and keeps the rest", () => {
    expect(selfContained("A unit vector has length 1 (see slide 14). It points one way. See the textbook for more.")).toBe("A unit vector has length 1. It points one way.");
    expect(selfContained("Two vectors are orthogonal (their dot product is 0).")).toBe("Two vectors are orthogonal (their dot product is 0).");
    // A sentence with maths is never thrown away.
    expect(selfContained("Refer to page 3 where \\(x = 1. Then\\) holds.")).toBe("Refer to page 3 where \\(x = 1. Then\\) holds.");
  });
});

it("knows when words need a picture, and when they bring what they show", () => {
  for (const s of ["The next questions use this picture.", "The vector drawn below is u.", "The angle labelled here is 30 degrees.", "As shown below, the lines meet."]) expect(needsPicture(s)).toBe(true);
  for (const s of ["Each operation can be undone, as shown below.\n\n| Operation | Undone by |\n|---|---|\n| swap | swap |", "The rows shown here:\n\n\\[ 0=1 \\]", "The image of f is a line."]) expect(needsPicture(s)).toBe(false);
});

it("a long question ends with a sentence or a word, never inside a formula", () => {
  const rule = "Symmetry holds. Then \\(a \\cdot b = b \\cdot a\\) for all. ";
  const long = rule.repeat(20).trim();
  const cut = text(long, 300)!;
  expect(cut.length).toBeLessThanOrEqual(300);
  expect(cut.endsWith(".")).toBe(true);
  expect(cut.split("\\(").length).toBe(cut.split("\\)").length);
  expect(text(`Take ${"x ".repeat(40)}\\(${"y+".repeat(100)}y\\)`, 120)).not.toContain("\\(");
  expect(text("Short.", 300)).toBe("Short.");
});

const png = (s: string) => Buffer.from(s.repeat(400)).toString("base64");
const img = (s: string, folded = false) => `<img src="data:image/png;base64,${png(s)}" alt="${s}"${folded ? " data-folded" : ""}>`;

describe("what a concept's files lack", () => {
  const line = (body: object[], recall: object[] = []) => missingLine(
    { concept: "C1", label: "Characters", missing: ["definition", "intuition", "example", "practice"], leads: [] } as never,
    { writing: { composed: new Map([["C1", { concept: "C1", body, recall }]]) } } as unknown as Partial<PageContext>);
  const say = (origin?: string) => ({ t: "say", text: "A character is in single quotes.", cite: ["u1"], origin });

  it("is only what the section really doesn't have", () => {
    expect(line([])).toContain("no definition or intuition or worked example or problem to practise for this.");
    // The readers' labels missed it, but the section says what a character is and asks about it.
    expect(line([say()], [{ q: "What is a character?", text: "One in single quotes.", cite: ["u1"] }])).toContain("Your course's files have no worked example for this.");
    expect(line([say(), say("generated")], [{ q: "What is a character?", text: "One in single quotes.", cite: ["u1"] }])).toBe("");
  });
});

describe("a run's pictures", () => {
  const start = async (o: { shrink?: boolean; send?: (p: SentPicture[]) => Promise<unknown> } = {}) => {
    const sent: SentPicture[][] = [];
    const shrink = vi.fn(async (files: string[], how: { kind: string }) => files.map((_, i) => Buffer.from(`${how.kind}${i}`)));
    const cache = await mkdtemp(join(tmpdir(), "padsync-pictures-test-"));
    const make = () => new RunPictures({ ...(o.shrink === false ? {} : { shrink }), send: o.send ?? (async (p) => { sent.push(p); }) }, cache);
    return { sent, shrink, make };
  };

  it("travel apart from the page, once each, small when they start folded", async () => {
    const t = await start();
    const run = t.make();
    const page = await run.page(`<p>One</p>${img("slide")}<details>${img("slide", true)}${img("other", true)}</details>`);
    const ids = [...page.matchAll(PICTURE_REF)].map((m) => m[1]);
    expect(ids).toHaveLength(3);
    expect(page).not.toMatch(/data:image|data-folded/);
    const all = t.sent.flat();
    expect(all.map((p) => p.mime).sort()).toEqual(["image/jpeg", "image/webp", "image/webp"]);
    expect(new Set(all.map((p) => p.id))).toEqual(new Set(ids));
    // The other page of the week shows one again: nothing more is made or sent.
    t.shrink.mockClear();
    const again = await run.page(img("slide"));
    expect(again).toContain(ids[0]);
    expect(t.sent.flat()).toHaveLength(3);
    expect(t.shrink).not.toHaveBeenCalled();
    // Nor in the next run, beyond sending them.
    const next = t.make();
    expect(await next.page(img("slide"))).toBe(again);
    expect(t.shrink).not.toHaveBeenCalled();
  });

  it("go as they are when they can't be made smaller, in requests the server takes", async () => {
    const t = await start({ shrink: false });
    const run = t.make();
    const big = (i: number) => `<img src="data:image/jpeg;base64,${Buffer.alloc(600_000, i).toString("base64")}">`;
    await run.page([1, 2, 3, 4, 5].map(big).join(""));
    expect(t.sent.map((b) => b.length)).toEqual([2, 2, 1]);
    for (const b of t.sent) expect(b.reduce((n, p) => n + p.data.length, 0)).toBeLessThan(1_800_000);
  });

  it("a page isn't handed on before its pictures are there", async () => {
    let up = false;
    const t = await start({ send: async () => { if (!up) throw new Error("offline"); } });
    const run = t.make();
    await expect(run.page(img("slide"))).rejects.toThrow("offline");
    up = true;
    expect(await run.page(img("slide"))).toMatch(PICTURE_REF);
    await expect(run.page(`<img src="#picture-${"0".repeat(32)}">`)).rejects.toThrow("never made");
  });

  it("an older app gets them in the page", () => {
    expect(inlinePictures(`${img("a", true)}<p data-folded>x</p>`)).toBe(`${img("a")}<p data-folded>x</p>`);
  });

  it("are sent again after a dropped connection, not after a refusal", async () => {
    const waits = [0, 0];
    const flaky = vi.fn().mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValue({ ok: true });
    await sendPictures(flaky, new AbortController().signal, waits);
    expect(flaky).toHaveBeenCalledTimes(2);
  });
});
