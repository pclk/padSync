// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ArtifactPage } from "@/components/ArtifactPage";
import { FoldCard } from "@/components/FoldCard";
import { folded, measureGeometry } from "@/lib/artifact-geometry";
import { foldAt, foldOf, openedFolds } from "@/lib/page-folds";

// What's behind a page's drop-downs is on the page: it opens in a card with its pictures and maths,
// wherever the page is drawn from, and an exported PDF has it laid out (src/lib/page-folds.ts).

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
  it("are read from the page by its place among the summaries", () => {
    const slide = foldAt(body, 0)!;
    expect(slide.title).toBe("Slide · p. 5");
    expect(slide.html).toContain(PIC);
    expect(slide.html).not.toContain("<summary>Slide");
    const answers = foldAt(body, 1)!;
    // The book's styles go with it, its maths is drawn, and the drop-down in it is still one.
    expect(answers.className).toBe("solution book");
    expect(answers.title).toContain("katex");
    expect(answers.html).toContain("katex");
    expect(answers.html).toContain("<summary>Why</summary>");
    expect(foldAt(body, 2)!.title).toBe("Why");
    expect(foldAt(body, 9)).toBeNull();
    expect(foldOf(document.createElement("details"))).toBeNull();
  });

  it("follow the page in a PDF, all of them open, without the notes on how it was made", () => {
    const page = document.createElement("div");
    page.innerHTML = openedFolds(body)!;
    expect([...page.querySelectorAll("h3")].map((h) => h.textContent!.slice(0, 7))).toEqual(["Slide ·", "Answers"]);
    expect(page.querySelector("img")?.getAttribute("src")).toBe(PIC);
    expect([...page.querySelectorAll("details")].map((d) => d.open)).toEqual([true]);
    expect(page.textContent).not.toContain("By AI");
    expect(openedFolds("<p>Nothing hidden</p>")).toBeNull();
  });

  it("show in a card that closes by its button and by Escape", () => {
    const close = vi.fn();
    const el = mount(createElement(FoldCard, { fold: foldAt(body, 1)!, css: ".solution { color: green; }", x: 16, y: 40, width: 600, maxHeight: 500, onClose: close }));
    const card = el.querySelector<HTMLElement>("[data-fold-card]")!;
    expect(card.getAttribute("aria-label")).toContain("Answers to");
    expect(card.querySelector("[data-fold-body]")!.className).toBe("solution book");
    expect(card.querySelector("style")!.textContent).toContain("green");
    act(() => card.querySelector<HTMLButtonElement>("button[aria-label=Close]")!.click());
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(close).toHaveBeenCalledTimes(2);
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

  it("opens a drop-down with its pictures, from the page's HTML", () => {
    const actions = [
      { kind: "fold", x: 10, y: 50, w: 200, h: 20, data: { text: "Slide · p. 5", body: "" } },
      { kind: "fold", x: 10, y: 90, w: 200, h: 20, data: { text: "Answers", body: "x = 2" } },
      { kind: "fold", x: 0, y: 0, w: 0, h: 0, data: { text: "Why", body: "Because." } },
    ];
    const art = { revision: "r", pdf: new Blob(), geometry: { v: 1 as const, producer: "webkit-mac:2-x", width: 1376, contentHeight: 300, snapshotHeight: 300, blocks: [], actions, text: [] } };
    const el = mount(createElement(ArtifactPage, { art, blocks: [], html: { body, css: "" }, zoom: 1 }));
    const buttons = [...el.querySelectorAll<HTMLButtonElement>("[data-artifact-action=fold]")];
    expect(buttons).toHaveLength(2);
    act(() => buttons[0].click());
    expect(el.querySelector("[data-fold-card] img")?.getAttribute("alt")).toBe("Slide 5");
    act(() => buttons[1].click());
    expect(el.querySelector("[data-fold-card]")?.textContent).toContain("Why");
    act(() => buttons[1].click());
    expect(el.querySelector("[data-fold-card]")).toBeNull();
  });
});
