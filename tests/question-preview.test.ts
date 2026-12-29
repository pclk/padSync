// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SectionView } from "@/components/SectionView";
import type { InkController } from "@/ink/controller";
import { newEntity, pageFoldRows } from "@/lib/store";
import type { SectionData } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));
vi.mock("react-router", async (real) => ({ ...(await real<typeof import("react-router")>()), useNavigate: () => vi.fn() }));
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

it("lets the writer read a hint and switch to the answer without inserting either into the ink surface", async () => {
  const body = String.raw`<div class="recall"><p>True or false?</p>
    <details class="hint"><summary>Hint</summary><p>Try the inverse.</p></details>
    <details><summary>Answer</summary><p>Yes, since \(ax=0\).</p></details></div><p>Next question</p>`;
  const section = newEntity<"section", SectionData>("section", "nb", "", { html: { body, css: "" }, order: 0, blocks: [], template: "plain", minHeight: 800, createdAt: 0 }, "s");
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const controller = { registerSection: vi.fn(), endGesture: vi.fn() } as unknown as InkController;
  // The editor divides client rects by the measured zoom (page width / offsetWidth).
  const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(1376);
  const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.matches("summary")) return new DOMRect(64, this.textContent === "Hint" ? 80 : 127, 560, 44);
    return new DOMRect(0, 0, 1376, 800);
  });
  try {
    await act(async () => root.render(createElement(SectionView, { section, index: 0, zoom: 1, controller, selection: null, draggingIds: null,
      editingTextId: null, setEditingTextId: vi.fn(), registerEl: vi.fn(), textMode: false })));
    const [hint, answer] = host.querySelectorAll<HTMLElement>(".section-content summary");
    expect(host.querySelectorAll("[data-line]")).toHaveLength(2);
    const card = () => document.querySelector<HTMLElement>("[data-question-preview]");
    await act(async () => hint.click());
    await act(async () => {
      await vi.waitFor(async () => expect(card() || (await pageFoldRows("s")).length).toBeTruthy());
    });
    expect(await pageFoldRows("s")).toHaveLength(0);
    expect(card()?.textContent).toContain("Try the inverse.");
    expect(card()?.textContent).not.toContain("Yes, since");
    await act(async () => answer.click());
    expect(card()?.querySelector(".katex")).toBeTruthy();
    expect(host.querySelector(".section-content details[open]")).toBeNull();
    await act(async () => answer.click());
    expect(card()).toBeNull();
    expect(await pageFoldRows("s")).toHaveLength(0);
    await act(async () => answer.click());
    const expand = [...card()!.querySelectorAll("button")].find(b => b.textContent === "Open in page")!;
    await act(async () => expand.click());
    expect(card()).toBeNull();
    await act(async () => {
      await vi.waitFor(async () => expect((await pageFoldRows("s"))[0]?.data.open).toBe(true));
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    rect.mockRestore();
    width.mockRestore();
  }
});
