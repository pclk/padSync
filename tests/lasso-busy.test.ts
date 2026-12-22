// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { LassoCircle } from "@/components/LassoCircle";
import { defaultLasso } from "@/lib/lasso-settings";

// Copy image on a dense page takes a moment: the selection's pill says so at once (performance plan 2.8).

describe("the lasso pill while an action works", () => {
  it("shows a spinner and what it's doing, and nothing when idle", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const section = document.createElement("div");
    document.body.append(section);
    const root = createRoot(host);
    const props = {
      selection: { sectionId: "s1", ids: new Set(["a"]), box: { minX: 10, minY: 86, maxX: 110, maxY: 140 } },
      sectionEl: () => section,
      zoom: 1,
      topInset: 52,
      settings: defaultLasso(true),
      prompts: [],
      onAction: () => {},
      onRecolor: () => {},
      onPrompt: () => {},
      onNote: () => {},
    };
    await act(async () => root.render(createElement(LassoCircle, { ...props, busy: "Copying…" })));
    // A selection too close to the notebook header puts its tools below the box.
    expect(parseFloat(document.querySelector<HTMLElement>(".lasso-circle")!.style.top)).toBeGreaterThan(140);
    expect(document.querySelector("[data-lasso-busy]")?.textContent).toBe("Copying…");
    expect(document.querySelector(".lasso-circle .animate-spin")).not.toBeNull();
    await act(async () => root.render(createElement(LassoCircle, { ...props, busy: null })));
    expect(document.querySelector("[data-lasso-busy]")).toBeNull();
    await act(async () => root.unmount());
  });
});
