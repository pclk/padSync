// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { StudyBlock } from "@/components/StudyBlocks";
import { toggleDisclosure } from "@/lib/page-taps";
import type { Block } from "@/lib/types";

// Reveals keep the page's geometry (docs/native-app-plan.md §6.5, step 4.0): what a reveal shows
// floats in a card over the page, and the blanks, lines and closed layout stay exactly as they were,
// so ink written on or around them stays attached on the Mac and the iPad.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
afterEach(() => host?.remove());

function mount(block: Block) {
  host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(createElement(StudyBlock, { block })));
  // Everything but the chips and their cards: the page as ink sees it.
  const page = () => {
    const copy = host.cloneNode(true) as HTMLElement;
    copy.querySelectorAll("[data-reveal-card], [data-reveal]").forEach((e) => e.remove());
    return copy.innerHTML;
  };
  const chip = () => host.querySelector<HTMLButtonElement>("[data-reveal]")!;
  return { page, chip };
}

describe("study block reveals", () => {
  const blocks: [string, Block, string][] = [
    ["cloze", { type: "cloze", text: "A {{bijection}} is one-to-one and {{onto}}." }, "bijection"],
    ["recall", { type: "recall", items: [{ q: "What is a set?", a: "A collection of distinct objects" }] }, "A collection of distinct objects"],
    ["reasons", { type: "steps", steps: [{ text: "Subtract 1", why: "to isolate x" }], blankWhy: true }, "to isolate x"],
    ["definitions", { type: "glossary", terms: [{ term: "Set", definition: "A collection", example: "{1, 2}" }], hideDefinitions: true }, "A collection"],
  ];
  for (const [name, block, answer] of blocks) {
    it(`${name}: the answer opens in a card and the page doesn't change`, () => {
      const { page, chip } = mount(block);
      const before = page();
      expect(host.textContent).not.toContain(answer);
      act(() => chip().click());
      const card = host.querySelector("[data-reveal-card]")!;
      expect(card.textContent).toContain(answer);
      expect(getComputedStyle(card).position === "absolute" || card.className.includes("absolute")).toBe(true);
      expect(page()).toBe(before);
      act(() => chip().click());
      expect(host.querySelector("[data-reveal-card]")).toBeNull();
      expect(page()).toBe(before);
    });
  }
});

describe("HTML page disclosures", () => {
  it("open over the page, and one that started open keeps its room when closed", () => {
    const root = document.createElement("div");
    root.className = "html-page";
    root.innerHTML = `<details><summary>Answer</summary><p>Forty-two</p><p>Because.</p></details><details open><summary>Worked example</summary><p>Step 1</p></details>`;
    document.body.append(root);
    const [closed, open] = [...root.querySelectorAll("details")];
    Object.defineProperty(open, "offsetHeight", { value: 180 });
    expect(toggleDisclosure(closed.querySelector("summary")!)).toBe(true);
    const card = closed.querySelector(":scope > [data-reveal-card]")!;
    expect(card.textContent).toBe("Forty-twoBecause.");
    expect([...closed.children].map((c) => c.tagName)).toEqual(["SUMMARY", "DIV"]);
    expect(closed.hasAttribute("data-fixed-reveal")).toBe(true);
    expect(toggleDisclosure(open.querySelector("summary")!)).toBe(false);
    expect(open.style.minHeight).toBe("180px");
    // Opening again doesn't wrap twice.
    toggleDisclosure(open.querySelector("summary")!);
    expect(open.querySelectorAll("[data-reveal-card]").length).toBe(1);
    root.remove();
  });
});
