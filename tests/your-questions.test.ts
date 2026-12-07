// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { fillQuestionSlots, questionsFor, slotConcepts } from "@/lib/your-questions";
import { questionSlot } from "../bridge/pages";
import type { StudyData } from "@/lib/types";

// "Your questions" on the Overview, filled live from the study record (docs/course-generation-plan.md 2.2).

const study = (questions: StudyData["questions"]): StudyData => ({ concept: "C5.1", questions, gaps: [], conversations: [], recorded: [], updatedAt: 0 });

describe("your questions", () => {
  it("lists open questions first, oldest first, then answered ones", () => {
    const d = study([
      { id: "a", text: "Why transitive?", at: 3, phase: "survey", closedAt: 9 },
      { id: "b", text: "What is a class?", at: 2, phase: "survey" },
      { id: "c", text: "Is = one?", at: 1, phase: "survey" },
    ]);
    expect(questionsFor(d)).toEqual([
      { text: "Is = one?", answered: false },
      { text: "What is a class?", answered: false },
      { text: "Why transitive?", answered: true },
    ]);
    expect(questionsFor(undefined)).toEqual([]);
  });

  it("fills a page's slot in the hint's own height, escapes what you wrote, and goes back to the hint", () => {
    const root = document.createElement("div");
    root.innerHTML = `<h3>Your questions</h3>${questionSlot("C5.1", "Ask in the Survey dialogue.")}`;
    expect(slotConcepts(root.innerHTML)).toEqual(["C5.1"]);
    const slot = root.querySelector<HTMLElement>("[data-study-questions]")!;
    slot.getBoundingClientRect = () => ({ height: 24.4 }) as DOMRect;
    const qs = [{ text: "Is <b>R</b> symmetric?", answered: false }, { text: "Why?", answered: true }];
    expect(fillQuestionSlots(root, (c) => (c === "C5.1" ? qs : undefined))).toBe(1);
    expect(slot.style.height).toBe("24.4px");
    expect(slot.querySelector("summary")!.textContent).toBe("2 questions you asked · 1 open, 1 answered");
    expect(slot.innerHTML).toContain("Is &lt;b&gt;R&lt;/b&gt; symmetric?");
    expect(slot.querySelector("li.answered")!.textContent).toBe("✓ Why?");
    // The same questions again: nothing is rebuilt (an open card stays open).
    const details = slot.querySelector("details")!;
    fillQuestionSlots(root, () => qs);
    expect(slot.querySelector("details")).toBe(details);
    // None left: the page's own hint, at its own height.
    expect(fillQuestionSlots(root, () => [])).toBe(0);
    expect(slot.innerHTML).toBe('<p class="slot" data-frame="">Ask in the Survey dialogue.</p>');
    expect(slot.getAttribute("style")).toContain("display: flow-root");
    expect(slot.style.height).toBe("");
  });
});
