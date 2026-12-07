// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { attempted, buildMistakeWorksheet, collectCourseMistakes } from "@/lib/review-worksheet";
import { liveSections, newEntity, putEntities } from "@/lib/store";
import type { FolderEntity, SectionEntity } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));
vi.mock("react-router", async (actual) => ({ ...(await actual<typeof import("react-router")>()), useNavigate: () => vi.fn() }));

// A review worksheet from two old mistakes (FT-041): one a handwritten slip in algebra, one a wrong
// diagram. Each is its own page with its earlier correction hidden; after a fresh attempt on each,
// revealing problem 1's correction leaves problem 2's hidden; the fresh ink survives a reopen.

const CROP_A = "data:image/jpeg;base64,AAAA", CROP_B = "data:image/jpeg;base64,BBBB";
const mistake = (id: string, front: string, back: string, crop: string, at: number, section: string) =>
  newEntity("card", "nb", section, { type: "basic", front, back, why: `Got ${id} wrong`, status: "approved", createdAt: at, mistakeRef: { notebookId: "nb", sectionId: section, strokeIds: ["x"], box: { minX: 0, minY: 0, maxX: 10, maxY: 10 }, cropSrc: crop, createdAt: at } }, id);

beforeEach(async () => {
  await db.entities.clear();
  await putEntities([
    newEntity("folder", "C", "", { name: "MA1521", createdAt: 0, course: { code: "MA1521" } }, "C"),
    newEntity("notebook", "nb", "", { title: "Week 3", createdAt: 0, folderId: "C" }, "nb"),
    newEntity("section", "nb", "", { order: 0, title: "Q2", blocks: [], template: "plain", createdAt: 0 }, "q2"),
    newEntity("section", "nb", "", { order: 1, title: "Q5", blocks: [], template: "plain", createdAt: 0 }, "q5"),
    mistake("m1", "Expand \\((a+b)^2\\).", "\\(a^2+2ab+b^2\\)", CROP_A, 100, "q2"),
    mistake("m2", "Sketch \\(y = 1/x\\) near 0.", "Two branches, asymptote at x = 0", CROP_B, 200, "q5"),
    newEntity("card", "other", "", { type: "basic", front: "Not this course", back: "", createdAt: 0, mistakeRef: { notebookId: "other", sectionId: "z", strokeIds: [], box: { minX: 0, minY: 0, maxX: 1, maxY: 1 }, cropSrc: CROP_A, createdAt: 300 } }, "m3"),
  ]);
});

describe("the worksheet", () => {
  it("is made from the course's past mistakes, one page each, corrections hidden", async () => {
    const items = await collectCourseMistakes("C");
    expect(items.map((m) => m.id)).toEqual(["card:m2", "card:m1"]);
    const course = (await db.entities.get("C")) as FolderEntity;
    const id = await buildMistakeWorksheet(course, items);
    const pages = await liveSections(id);
    expect(pages.map((p) => p.data.blocks[0])).toEqual([{ type: "markdown", text: "Sketch \\(y = 1/x\\) near 0." }, { type: "markdown", text: "Expand \\((a+b)^2\\)." }]);
    // The earlier answer isn't on the page: only behind its reveal.
    expect(JSON.stringify(pages[0].data.blocks)).not.toContain("Two branches");
    expect(pages[0].data.priorCorrection).toEqual({ cropSrc: CROP_B, sectionRef: { notebookId: "nb", sectionId: "q5" }, note: "Got m2 wrong" });

    // Fresh attempts on both, then reveal problem 1's correction only.
    await putEntities(pages.map((p, i) => newEntity("stroke", id, p.id, { tool: "pen", color: "#111", size: 2, pts: [1, 1, 0.5, 1, 0, 0], t0: 0, input: "pen", device: "d" }, `fresh${i}`)));
    expect(await attempted(pages[0].id)).toBe(true);
    const { SolutionReveal } = await import("@/components/SectionView");
    const hosts = pages.map(() => document.createElement("div"));
    const roots = hosts.map((h) => { document.body.append(h); return createRoot(h); });
    await act(async () => pages.forEach((p, i) => roots[i].render(createElement(SolutionReveal, { solution: p.data.solution, prior: p.data.priorCorrection, gated: true, attempted: true, zoom: 1 }))));
    await act(async () => hosts[0].querySelector<HTMLButtonElement>("[data-compare-prior]")!.click());
    expect(hosts[0].querySelector<HTMLImageElement>("[data-prior-correction] img")!.src).toBe(CROP_B);
    expect(hosts[1].querySelector("[data-prior-correction]")).toBeNull();
    await act(async () => hosts[1].querySelector<HTMLButtonElement>("[data-compare-prior]")!.click());
    expect(hosts[1].querySelector<HTMLImageElement>("[data-prior-correction] img")!.src).toBe(CROP_A);
    await act(async () => roots.forEach((r) => r.unmount()));

    // Reopen: the fresh ink and the hidden corrections are still there.
    db.close();
    await db.open();
    const again = (await liveSections(id)) as SectionEntity[];
    expect(again.map((p) => p.data.priorCorrection?.cropSrc)).toEqual([CROP_B, CROP_A]);
    expect(await db.entities.where("kind").equals("stroke").filter((s) => !s.deleted).count()).toBe(2);
  });

  it("asks for at least one mistake", async () => {
    await expect(buildMistakeWorksheet((await db.entities.get("C")) as FolderEntity, [])).rejects.toThrow(/at least one/);
  });
});
