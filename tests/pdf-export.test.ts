// @vitest-environment jsdom
import { createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SectionEntity, TextBoxEntity } from "@/lib/types";

// The database (children by section and kind), html-to-image's captures and the pages taken.
const { children, sectionsOf, captures, taken } = vi.hoisted(() => ({
  children: new Map<string, unknown[]>(),
  sectionsOf: new Map<string, unknown[]>(),
  captures: [] as { height: number; textboxes: number }[],
  taken: [] as { id: string; mounted: number; html: boolean; text: string; minHeight: string }[],
}));
vi.mock("@/lib/store", () => ({
  pageChildren: async (sectionId: string, kind: string) => children.get(`${sectionId}/${kind}`) ?? [],
  pageFoldRows: async () => [],
  liveSections: async (notebookId: string) => sectionsOf.get(notebookId) ?? [],
}));

// html-to-image: record the size it's asked for and hand back a canvas-like object.
vi.mock("html-to-image", () => ({
  toCanvas: async (el: HTMLElement, opts: { height: number; width: number; filter: (n: Node) => boolean }) => {
    captures.push({ height: opts.height, textboxes: [...el.querySelectorAll("[data-textbox]")].filter((n) => opts.filter(n)).length });
    const ctx = new Proxy({}, { get: () => () => undefined });
    return { width: opts.width * 2, height: opts.height * 2, getContext: () => ctx, toBlob: (cb: (b: Blob) => void) => cb(new Blob(["png"])) };
  },
}));

// Capture is mocked for off-screen printing: what matters is what's mounted when each page is taken.
vi.mock("@/lib/pdf-export", async (original) => ({
  ...(await original<typeof import("@/lib/pdf-export")>()),
  sectionPage: async (s: SectionEntity, el: HTMLElement) => {
    taken.push({ id: s.id, mounted: document.querySelectorAll("[data-section-id]").length, html: !!el.querySelector("[data-html-page]") && !!el.querySelector("[data-html-backdrop]"), text: el.textContent ?? "", minHeight: el.style.minHeight });
    return { jpeg: new Uint8Array([0xff, 0xd8]), w: 2, h: 2, cssW: 1, cssH: 1 };
  },
}));

const section = (id: string, data: Partial<SectionEntity["data"]> = {}): SectionEntity =>
  ({ id, kind: "section", notebookId: "nb", parentId: "", hlc: "1", deleted: 0, dirty: 0, data: { template: "plain", minHeight: 300, blocks: [], order: 0, createdAt: 0, ...data } }) as unknown as SectionEntity;
const textbox = (id: string, y: number, text = "note"): TextBoxEntity =>
  ({ id, kind: "textbox", data: { x: 40, y, w: 300, text, fontSize: 16, color: "#000" } }) as unknown as TextBoxEntity;

/** jsdom has no layout: give elements the sizes a browser would. */
function layout(el: HTMLElement, box: { top?: number; height?: number }) {
  if (box.top !== undefined) Object.defineProperty(el, "offsetTop", { configurable: true, value: box.top });
  if (box.height !== undefined) Object.defineProperty(el, "offsetHeight", { configurable: true, value: box.height });
}

beforeEach(() => {
  children.clear();
  sectionsOf.clear();
  captures.length = 0;
  document.body.innerHTML = "";
});

describe("section pages (PS-025)", () => {
  it("fails instead of leaving out a section that isn't rendered", async () => {
    const { sectionPages } = await import("@/lib/pdf-export");
    const el = document.createElement("section");
    await expect(sectionPages([section("a"), section("b")], (id) => (id === "b" ? el : undefined))).rejects.toThrow("Could not render section 1 of 2");
  });
});

describe("text box heights (PS-027)", () => {
  function sectionEl(noteHeight: number, sectionHeight: number) {
    const el = document.createElement("section");
    const note = document.createElement("div");
    note.dataset.textbox = "1";
    el.appendChild(note);
    document.body.appendChild(el);
    layout(el, { height: sectionHeight });
    layout(note, { top: 100, height: noteHeight });
    Object.defineProperty(note, "offsetParent", { configurable: true, value: el });
    return el;
  }

  it("measures a wrapped note instead of assuming one line", async () => {
    const { sectionPng, textBoxBottom } = await import("@/lib/export");
    children.set("a/textbox", [textbox("t", 100, Array(20).fill("line").join("\n\n"))]);
    const el = sectionEl(480, 1200);
    expect(textBoxBottom(el)).toBe(580);
    await sectionPng(section("a"), el);
    expect(captures[0].height).toBe(628);
  });

  it("keeps a note that runs past the end of its section", async () => {
    const { sectionPng } = await import("@/lib/export");
    children.set("a/textbox", [textbox("t", 100)]);
    await sectionPng(section("a"), sectionEl(480, 300));
    expect(captures[0].height).toBe(628);
  });

  it("leaves notes out of the height when they're left out of the picture", async () => {
    const { sectionPng } = await import("@/lib/export");
    children.set("a/textbox", [textbox("t", 100)]);
    await sectionPng(section("a"), sectionEl(480, 1200), 2, { notes: true });
    expect(captures[0]).toEqual({ height: 48, textboxes: 0 });
  });

  it("keeps a line's height as the floor without layout", async () => {
    const { sectionPng } = await import("@/lib/export");
    children.set("a/textbox", [textbox("t", 100)]);
    const el = document.createElement("section");
    layout(el, { height: 1000 });
    await sectionPng(section("a"), el);
    expect(captures[0].height).toBe(208);
  });
});

describe("printing sections off screen (PS-026, PS-030)", () => {

  beforeEach(() => {
    taken.length = 0;
    // jsdom lacks these.
    (globalThis as { CSS?: unknown }).CSS ??= { escape: (s: string) => s };
    (HTMLImageElement.prototype as { decode?: () => Promise<void> }).decode = () => Promise.resolve();
  });

  it("prints an imported HTML lesson with its text, styles and pictures under the notes", async () => {
    const { PrintSection } = await import("@/components/PrintNotebook");
    const { createRoot } = await import("react-dom/client");
    const { flushSync } = await import("react-dom");
    const host = document.createElement("div");
    document.body.appendChild(host);
    const lesson = section("h", { html: { body: `<h1>Photosynthesis lesson</h1><p class="lead">Light reactions</p><img src="data:image/png;base64,AAAA" alt="Chloroplast">`, css: ".lead { color: green }" } });
    const root = createRoot(host);
    flushSync(() => root.render(createElement(PrintSection, { section: lesson, index: 0, minHeight: 300, texts: [textbox("t", 50, "My note")], images: [] })));
    expect(host.querySelector("[data-html-page]")?.textContent).toContain("Photosynthesis lesson");
    expect(host.querySelector("[data-html-backdrop]")).not.toBeNull();
    expect(host.querySelector("[data-html-page] img")?.getAttribute("alt")).toBe("Chloroplast");
    expect(host.querySelector("[data-html-page] style")?.textContent).toContain("green");
    // In flow, so the section grows with the lesson; the note is drawn over it.
    expect(host.querySelector(".section-content")?.className).toContain("relative");
    expect(host.querySelector("[data-textbox]")?.textContent).toContain("My note");
    // A book chapter keeps its typography.
    flushSync(() => root.render(createElement(PrintSection, { section: section("c", { chapter: "One", blocks: [{ type: "markdown", text: "Hi" }] }), index: 0, minHeight: 300, texts: [], images: [] })));
    expect(host.querySelector(".section-content")?.className).toContain("book-prose");
  });

  it("mounts one section at a time, in order, across notebooks, with steady progress", async () => {
    const { notebooksPdf } = await import("@/components/PrintNotebook");
    sectionsOf.set("n1", Array.from({ length: 10 }, (_, i) => section(`a${i}`, { title: `A${i}` })));
    sectionsOf.set("empty", []);
    sectionsOf.set("n2", [section("b0", { html: { body: "<p>Lesson</p>", css: "" } }), section("b1")]);
    const progress: number[] = [];
    const pdf = await notebooksPdf(["n1", "empty", "n2"], (done, total) => progress.push(done / total));
    expect(taken.map((t) => t.id)).toEqual([...Array.from({ length: 10 }, (_, i) => `a${i}`), "b0", "b1"]);
    expect(Math.max(...taken.map((t) => t.mounted))).toBe(1);
    expect(taken[10].html).toBe(true);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.at(-1)).toBe(1);
    expect(pdf.type).toBe("application/pdf");
    expect(document.querySelectorAll("[data-section-id]")).toHaveLength(0);
  });

  it("exports every section of a notebook whatever the editor folds (Questions only)", async () => {
    const { sectionsPdf } = await import("@/components/PrintNotebook");
    const pack = [section("q1", { title: "Q1" }), section("ans", { title: "Answers" }), section("q2", { title: "Q2" }), section("sheet", { title: "Sheet" })];
    children.set("ans/textbox", [textbox("t", 40, "Marked answer")]);
    await sectionsPdf(pack);
    expect(taken.map((t) => t.id)).toEqual(["q1", "ans", "q2", "sheet"]);
    expect(taken[1].text).toContain("Marked answer");
    await expect(sectionsPdf([])).rejects.toThrow("Nothing to export");
  });

  it("grows a printed section to cover a note longer than its estimate", async () => {
    const { sectionsPdf } = await import("@/components/PrintNotebook");
    children.set("long/textbox", [textbox("t", 100, "long")]);
    const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
    const offsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetTop");
    const offsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetParent");
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get() { return this.dataset.textbox ? 700 : this.dataset.sectionId ? 300 : 0; } });
    Object.defineProperty(HTMLElement.prototype, "offsetTop", { configurable: true, get() { return this.dataset.textbox ? 100 : 0; } });
    Object.defineProperty(HTMLElement.prototype, "offsetParent", { configurable: true, get() { return this.parentElement; } });
    try {
      await sectionsPdf([section("long")]);
    } finally {
      Object.defineProperty(HTMLElement.prototype, "offsetHeight", offsetHeight!);
      Object.defineProperty(HTMLElement.prototype, "offsetTop", offsetTop!);
      Object.defineProperty(HTMLElement.prototype, "offsetParent", offsetParent!);
    }
    expect(taken[0].minHeight).toBe("848px");
  });
});
