// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArtifactPage } from "@/components/ArtifactPage";
import { folded, measureGeometry, type ArtifactGeometry } from "@/lib/artifact-geometry";
import { openedFolds } from "@/lib/page-folds";
import { foldRowId, PageOpening } from "@/lib/page-opening";
import { LESSON, pages } from "./helpers/opening";

// What's behind a page's drop-downs: a page drawn from its PDF opens them in itself (ArtifactPage.tsx),
// and an exported PDF has them laid out after it (src/lib/page-folds.ts).

const drawn = vi.hoisted(() => [] as { revision: string; from: number; to: number }[]);
vi.mock("@/lib/artifacts", async (real) => ({
  ...(await real<typeof import("@/lib/artifacts")>()),
  artifactImage: async (art: { revision: string }, _scale: number, from: number, to: number) => { drawn.push({ revision: art.revision, from, to }); return `blob:${art.revision}`; },
}));
URL.revokeObjectURL ??= () => {};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const PIC = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const body = `<section data-concept="C1"><h2>Vectors</h2><details class="src"><summary>Slide · p. 5</summary><figure class="fig" data-source="w1" data-unit="u5"><img src="${PIC}" alt="Slide 5"></figure></details>
<aside class="book"><p class="label">Practice</p><details class="solution"><summary>Answers to \\(x^2\\)</summary><p>\\(x = 2\\)</p><details><summary>Why</summary><p>Because.</p></details></details></aside>
<details class="made"><summary>How this section was made</summary><p>By AI.</p></details></section>`;

let host: HTMLDivElement | undefined;
afterEach(() => { host?.remove(); host = undefined; });
const mount = (el: React.ReactElement) => {
  host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(el));
  return host;
};

describe("a drop-down's contents", () => {
  it("follow the page in a PDF, all of them open, without the notes on how it was made", () => {
    const page = document.createElement("div");
    page.innerHTML = openedFolds(body)!;
    expect([...page.querySelectorAll("h3")].map((h) => h.textContent!.slice(0, 7))).toEqual(["Slide ·", "Answers"]);
    expect(page.querySelector("img")?.getAttribute("src")).toBe(PIC);
    expect([...page.querySelectorAll("details")].map((d) => d.open)).toEqual([true]);
    expect(page.textContent).not.toContain("By AI");
    expect(openedFolds("<p>Nothing hidden</p>")).toBeNull();
  });
});

describe("a page drawn from its PDF", () => {
  const page = () => {
    const el = document.createElement("section");
    el.innerHTML = `<div class="section-content">${body}<div class="problem" data-unit="p1"><p class="qtitle">Q1</p></div><details><summary>More</summary><div class="problem" data-unit="p2"><p class="qtitle">Q2</p><a href="https://x.test">link</a></div></details></div>`;
    document.body.append(el);
    // A browser that hides a closed drop-down with content-visibility still gives its insides a place.
    for (const e of el.querySelectorAll("*")) e.getBoundingClientRect = () => new DOMRect(10, 20, 30, 40);
    return el;
  };

  it("has no tap areas for what's inside a closed drop-down, and keeps its count of them", () => {
    const el = page();
    const content = el.firstElementChild!;
    expect(folded(el.querySelector("summary")!)).toBe(false);
    expect(folded(el.querySelector("img")!)).toBe(true);
    const g = measureGeometry({ producer: "t", section: el, content, blocksRoot: content, snapshotHeight: 100, textLimit: 0 });
    expect(g.actions.filter((a) => a.kind === "fold").map((a) => [String(a.data!.text).slice(0, 5), a.w > 0])).toEqual([["Slide", true], ["Answe", true], ["Why", false], ["How t", true], ["More", true]]);
    expect(g.actions.find((a) => a.data?.unit === "u5")).toMatchObject({ kind: "source", w: 0 });
    expect(g.actions.filter((a) => a.kind === "problem").map((a) => a.data!.unit)).toEqual(["p1"]);
    expect(g.actions.some((a) => a.kind === "link")).toBe(false);
    el.remove();
  });

  it("opens a line in the page, out of its fold sheet", async () => {
    const { closed, sheet, keys } = pages(LESSON);
    const art = (revision: string, geometry: ArtifactGeometry) => ({ revision, pdf: new Blob(), geometry });
    const pressed = vi.fn();
    const show = async (open: number[]) => {
      const opening = new PageOpening(closed, sheet, open.map((n) => ({ id: foldRowId("s", keys[n]), data: { key: keys[n], open: true } })));
      const el = mount(createElement(ArtifactPage, { art: art("p", closed), sheet: art("s", sheet), opening, lines: opening.lines(), onLine: pressed, blocks: [], zoom: 1 }));
      await act(async () => {});
      return el;
    };
    let el = await show([]);
    const lines = () => [...el.querySelectorAll<HTMLButtonElement>("[data-artifact-action=fold]")];
    // The slides inside the first answer have no place while it's closed.
    expect(lines().map((l) => l.getAttribute("aria-expanded"))).toEqual(Array(5).fill("false"));
    expect(el.querySelectorAll("[data-slice=page]")).toHaveLength(1);
    act(() => lines()[2].click());
    expect(pressed).toHaveBeenCalledWith(2);
    el.remove();
    el = await show([2]);
    expect(lines()).toHaveLength(7);
    expect(el.querySelector<HTMLElement>("[data-artifact]")!.style.height).toBe(`${closed.snapshotHeight + 342}px`);
    const held = [...el.querySelectorAll<HTMLElement>("[data-slice=sheet]")];
    expect(held.length).toBeGreaterThan(1);
    // Only that part of the sheet is drawn, and each piece shows its own place in it.
    expect(drawn.at(-1)).toMatchObject({ revision: "s" });
    expect(drawn.at(-1)!.to - drawn.at(-1)!.from).toBeLessThan(sheet.snapshotHeight / 2);
    for (const h of held) expect(parseFloat(h.querySelector("img")!.style.top)).toBeLessThanOrEqual(0);
  });
});
