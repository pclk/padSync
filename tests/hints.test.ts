// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { buildBundle, DEFAULT_CONTEXT, type ContextOptions, type SectionInput } from "@/lib/context";
import { hintBundle, hintContext, renderParts, splitHintLadder, MAX_RENDER_PART } from "@/lib/hints";
import { PNG_DATA_URL } from "./helpers/worker-api";

// Progressive hints grounded in the whole section (FT-031): an assumption written at the top of a
// tall section, a stalled derivation 1,300 px below, the screen scrolled to the bottom and nothing
// lassoed. The hint's bundle still has the whole section (its top too), the render in legible
// parts; the reply's ladder shows its first rung only, the rest when asked.

const PNG = PNG_DATA_URL.split(",")[1];
const tall: SectionInput = {
  id: "s1",
  data: { order: 1, title: "Q3", blocks: [{ type: "markdown", text: "Prove that \\(n^2\\) is odd." }], template: "plain", minHeight: 1600, createdAt: 0, solution: "Write n = 2k+1 …" },
  notes: ["Assume n is odd (y = 80)", "n^2 = (2k+1)^2 = … stuck here (y = 1400)"],
  lastActivity: 0,
  render: { base64: PNG, width: 1376, height: 1600 },
};
// The chat as it was: the section scrolled to its bottom part only.
const cropped: ContextOptions = { ...DEFAULT_CONTEXT, scope: "section" as ContextOptions["scope"], sectionIds: ["s1"], view: { slices: [{ sectionId: "s1", y0: 1100, y1: 1600, h: 1600 }], x0: 0, x1: 1376 } };

describe("a hint's context", () => {
  it("is the whole section, uncropped, with its notes and hidden solution", () => {
    const o = hintContext(cropped, "s1");
    expect(o).toMatchObject({ scope: "sections", sectionIds: ["s1"], renders: true, notes: true, solutions: true, view: null });
    const parts = renderParts(1600 * 2);
    const input = { ...tall, render: null, renderParts: parts.map((p) => ({ base64: PNG, width: 2752, height: p.h })) };
    const b = hintBundle(buildBundle({ title: "Sheet", sections: [input], selection: null }, o));
    const text = b.files.filter((f) => f.text).map((f) => f.text).join("\n");
    expect(text).toContain("Assume n is odd (y = 80)"); // the top assumption
    expect(text).toContain("stuck here (y = 1400)");
    expect(text).toContain("Write n = 2k+1"); // the solution, to steer by (never to quote)
    expect(text).not.toMatch(/to 100% of the way down|zoomed in/);
    const renders = b.files.filter((f) => f.path.startsWith("renders/")).map((f) => f.path);
    expect(renders).toEqual(parts.map((_, k) => `renders/01-q3-part${k + 1}.png`));
    expect(b.files.some((f) => f.path === "hint.md" && /Never state the final answer/.test(f.text!))).toBe(true);
    expect(b.files.some((f) => f.path === "focus.png")).toBe(false); // nothing lassoed
  });

  it("adds a lassoed area as a focus, never instead of the section", () => {
    const b = hintBundle(buildBundle({ title: "Sheet", sections: [tall], selection: null }, hintContext(cropped, "s1")), { base64: PNG, width: 10, height: 10 });
    expect(b.files.map((f) => f.path)).toEqual(expect.arrayContaining(["focus.png", "focus.md", "renders/01-q3.png"]));
  });

  it("cuts tall renders into overlapping parts that cover it all", () => {
    expect(renderParts(1000)).toEqual([{ y: 0, h: 1000 }]);
    const parts = renderParts(5000);
    expect(parts[0].y).toBe(0);
    expect(parts.at(-1)!.y + parts.at(-1)!.h).toBe(5000);
    for (const p of parts) expect(p.h).toBeLessThanOrEqual(MAX_RENDER_PART);
    for (let i = 1; i < parts.length; i++) expect(parts[i].y).toBeLessThan(parts[i - 1].y + parts[i - 1].h);
  });
});

const reply = `\`\`\`padsync-hints
{"groundedIn":"your assumption that n is odd, at the top","steps":[{"level":1,"kind":"question","prompt":"What does 'n is odd' let you write n as?"},{"level":2,"kind":"nudge","prompt":"Expand that square."},{"level":3,"kind":"next_step","prompt":"Group the terms as 2(…) + 1."}]}
\`\`\``;

describe("the ladder", () => {
  it("parses the block, falls back to plain text, and waits while streaming", () => {
    const { text, ladder } = splitHintLadder(reply);
    expect(text).toBe("");
    expect(ladder!.groundedIn).toMatch(/n is odd/);
    expect(ladder!.steps.map((s) => s.kind)).toEqual(["question", "nudge", "next_step"]);
    expect(splitHintLadder("1. First think.\n2. Then expand.").ladder!.steps.map((s) => s.prompt)).toEqual(["First think.", "Then expand."]);
    expect(splitHintLadder("```padsync-hints\n{\"steps\":[{\"pro", { streaming: true }).ladder).toBeNull();
  });

  it("shows the first hint only, the next when asked, and can stop", async () => {
    const { HintCard } = await import("@/components/chat/HintCard");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(HintCard, { ladder: splitHintLadder(reply).ladder! })));
    expect(host.textContent).toContain("What does 'n is odd' let you write n as?");
    expect(host.textContent).not.toContain("Expand that square");
    expect(host.textContent).not.toContain("Group the terms");
    expect(host.textContent).toContain("your assumption that n is odd, at the top");
    const button = (name: RegExp) => [...host.querySelectorAll("button")].find((b) => name.test(b.textContent ?? ""))!;
    await act(async () => button(/Next hint \(2 of 3\)/).click());
    expect(host.textContent).toContain("Expand that square");
    expect(host.textContent).not.toContain("Group the terms");
    await act(async () => button(/Stop/).click());
    expect(button(/Next hint/)).toBeUndefined();
    expect(host.textContent).not.toContain("Group the terms");
    await act(async () => root.unmount());
  });
});
