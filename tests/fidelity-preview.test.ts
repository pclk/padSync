// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseEpub } from "@/lib/epub";
import { bookReport, exportReport, htmlReport, issueCounts, type ConversionReport } from "@/lib/fidelity";
import { parseHtmlPage } from "@/lib/html-page";
import type { NotebookEntity, SectionEntity, TextBoxData } from "@/lib/types";
import { CORPUS, zipFolder } from "./helpers/corpus";

// The conversion preview (FT-016) on the corpus's degraded fixtures (FT-012): missing maths, a
// picture that can't come through, and a page folded away. Each issue names its page; Cancel writes
// and downloads nothing; going on imports or exports as before; a clean conversion isn't stopped.

const { created, downloads, rendered, checks } = vi.hoisted(() => ({
  created: [] as { title: string; sections: number }[],
  downloads: [] as string[],
  rendered: [] as string[][],
  checks: { report: null as ConversionReport | null },
}));
vi.mock("@/lib/store", () => ({
  createNotebook: vi.fn(async (title: string, sections: unknown[]) => { created.push({ title, sections: sections.length }); return `nb-${created.length}`; }),
  listNotebooks: () => [{ id: "a", kind: "notebook", data: { title: "Algebra", createdAt: 1 } }],
  listFolders: () => [], sectionCountsByNotebook: vi.fn(), lastEditedTimes: vi.fn(),
  createFolder: vi.fn(), deleteFolders: vi.fn(), restoreFolders: vi.fn(), moveItems: vi.fn(), setDeleted: vi.fn(), putEntities: vi.fn(),
  liveSections: async () => [], liveChildren: async () => [],
}));
vi.mock("@/lib/page-images", () => ({ encodeImage: async () => ({ src: "data:image/png;base64,AA==" }), encodeCover: async () => null }));
vi.mock("@/lib/pdf", () => ({ cachePdf: vi.fn(), pdfEngine: vi.fn(), sweepStoredPdfs: vi.fn() }));
vi.mock("@/lib/native", async (original) => ({ ...(await original<typeof import("@/lib/native")>()), openNotebookNative: () => false }));
vi.mock("@/lib/native-store", () => ({ nativeStore: () => null }));
vi.mock("@/lib/course-jobs", async (original) => ({ ...(await original<typeof import("@/lib/course-jobs")>()), showNotice: vi.fn() }));
vi.mock("@/lib/download", () => ({ downloadFile: (name: string) => void downloads.push(name) }));
vi.mock("@/components/PrintNotebook", () => ({
  exportCheck: async () => checks.report!,
  notebooksPdf: async (ids: string[]) => (rendered.push(ids), new Blob(["%PDF"])),
}));
vi.mock("dexie-react-hooks", () => ({
  useLiveQuery: (fn: unknown) => (typeof fn === "function" && ["listNotebooks", "listFolders"].includes(fn.name) ? fn() : undefined),
}));
vi.mock("react-router", async (actual) => ({ ...(await actual<typeof import("react-router")>()), useNavigate: () => vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {}, deviceId: () => "test" }));
vi.mock("@/components/SyncBadge", () => ({ SyncBadge: () => null }));

const nb = (name: string) => JSON.parse(readFileSync(join(CORPUS, name), "utf8")) as { sections: SectionEntity[]; children: { kind: string; parentId: string; data: TextBoxData }[]; hidden: string[] };
const textboxes = (n: ReturnType<typeof nb>) => {
  const m = new Map<string, TextBoxData[]>();
  for (const c of n.children) if (c.kind === "textbox") m.set(c.parentId, [...(m.get(c.parentId) ?? []), c.data]);
  return m;
};
const epubFile = (dir: string) => new File([zipFolder(join(CORPUS, dir)) as BlobPart], `${dir}.epub`, { type: "application/epub+zip" });
const htmlFile = (name: string) => new File([readFileSync(join(CORPUS, name), "utf8")], name, { type: "text/html" });

describe("reports: each issue at its page", () => {
  it("an EPUB's equation it couldn't convert and its missing picture", async () => {
    const book = await parseEpub(zipFolder(join(CORPUS, "epub-degraded")), async () => "data:image/png;base64,AA==");
    const r = bookReport("epub-degraded.epub", book);
    expect(r.direction).toBe("import");
    expect(r.totalPages).toBe(2);
    expect(r.issues.map((i) => [i.kind, i.pageIndex, i.locationLabel])).toEqual([
      ["unsupported-math", 0, "Chapter 1 · 1. The Fourier transform"],
      ["missing-illustration", 1, "Chapter 2 · 2. Filters"],
    ]);
    expect(r.issues[1].detail).toContain("response.svg");
    expect(r.issues[1].detail).toContain("Magnitude response");
    // The clean book: nothing to say.
    expect(bookReport("x", await parseEpub(zipFolder(join(CORPUS, "epub-clean")), async () => "data:image/png;base64,AA==")).issues).toEqual([]);
  });

  it("an HTML page's picture that can't load and its removed frame", () => {
    const r = htmlReport("lesson-degraded.html", parseHtmlPage(readFileSync(join(CORPUS, "lesson-degraded.html"), "utf8"), "lesson-degraded.html"));
    expect(r.issues.map((i) => [i.kind, i.pageIndex, i.locationLabel])).toEqual([
      ["missing-illustration", 0, "Section 1 · Injective functions"],
      ["omitted-html", 1, "Section 2 · Interactive check"],
    ]);
    expect(r.issues[0].detail).toContain("injection.png");
    expect(htmlReport("x", parseHtmlPage(readFileSync(join(CORPUS, "lesson-clean.html"), "utf8"))).issues).toEqual([]);
  });

  it("a notebook export: the folded page, the note past the edge, the empty imported page", () => {
    const n = nb("notebook-degraded.json");
    const r = exportReport("Calculus.pdf", n.sections, { hidden: new Set(n.hidden), textboxes: textboxes(n) });
    expect(r.direction).toBe("export");
    expect(r.issues.map((i) => [i.kind, i.pageIndex, i.locationLabel])).toEqual([
      ["cropped-annotation", 0, "Page 1 · Question 1"],
      ["collapsed-page", 1, "Page 2 · Answer 1"],
      ["omitted-html", 2, "Page 3 · Reference"],
    ]);
    expect(issueCounts(r).map((c) => c.count)).toEqual([1, 1, 1]);
    const clean = nb("notebook-clean.json");
    // A 20-line note inside the page isn't flagged: it's measured whole (PS-027), not cut.
    expect(exportReport("x", clean.sections, { hidden: new Set(clean.hidden), textboxes: textboxes(clean) }).issues).toEqual([]);
  });
});

let root: Root | undefined;
let host: HTMLDivElement;
const render = async (el: ReturnType<typeof createElement>) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(MemoryRouter, null, el)));
};
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const button = (label: string | RegExp, within: ParentNode = dialog() ?? document) => [...within.querySelectorAll<HTMLButtonElement>("button")].find((b) => (typeof label === "string" ? b.textContent?.trim() === label : label.test(b.textContent ?? "")));
const click = (el: Element | undefined | null) => act(async () => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
const until = async (ok: () => unknown) => { for (let i = 0; i < 200 && !ok(); i++) await act(() => new Promise((r) => setTimeout(r, 5))); expect(ok()).toBeTruthy(); };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  created.length = downloads.length = rendered.length = 0;
  localStorage.clear();
});
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; vi.unstubAllGlobals(); });

describe("the preview dialog", () => {
  it("summarises, shows each issue's page, and cancels on Escape", async () => {
    const n = nb("notebook-degraded.json");
    const report = exportReport("Calculus.pdf", n.sections, { hidden: new Set(n.hidden), textboxes: textboxes(n) });
    const onCancel = vi.fn(), onContinue = vi.fn();
    const { FidelityPreviewDialog } = await import("@/components/FidelityPreviewDialog");
    await render(createElement(FidelityPreviewDialog, { report, onCancel, onContinue }));
    const status = document.querySelector('[role="status"]')!.textContent!;
    expect(status).toContain("3 pages");
    expect(status).toContain("3 things won't come through");
    expect(document.querySelector("[data-fidelity-page]")!.getAttribute("data-fidelity-page")).toBe("0");
    await click(document.querySelector('[data-fidelity-issue="collapsed-page"]'));
    expect(document.querySelector("[data-fidelity-page]")!.textContent).toContain("Page 2: Answer 1");
    expect(document.activeElement?.textContent).toBe("Cancel");
    await act(async () => { dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onContinue).not.toHaveBeenCalled();
  });
});

describe("importing with the preview", () => {
  const mountImport = async () => {
    const { default: PdfImport } = await import("@/components/PdfImport");
    const ref = createRef<import("@/components/PdfImport").PdfImportHandle>();
    await render(createElement(PdfImport, { inline: false, ref }));
    return ref;
  };

  it("pauses a degraded EPUB before saving; Cancel saves nothing, Import anyway saves it", async () => {
    const ref = await mountImport();
    let result: Promise<import("@/components/PdfImport").ImportBatchResult>;
    await act(async () => { result = ref.current!.importFiles([epubFile("epub-degraded")], ""); });
    await until(dialog);
    expect(dialog()!.textContent).toContain("Chapter 1 · 1. The Fourier transform");
    expect(dialog()!.textContent).toContain("Chapter 2 · 2. Filters");
    await click(button("Cancel"));
    const cancelled = await result!;
    expect(created).toEqual([]);
    expect(cancelled.results).toEqual([{ name: "epub-degraded.epub", ok: false, error: "Not imported: cancelled at the preview." }]);
    expect(dialog()).toBeNull();

    await act(async () => { result = ref.current!.importFiles([epubFile("epub-degraded")], ""); });
    await until(dialog);
    await click(button("Import anyway"));
    expect((await result!).results[0].ok).toBe(true);
    expect(created).toEqual([{ title: "Signals Primer", sections: expect.any(Number) }]);
  });

  it("imports a clean page without stopping, and a degraded one only once confirmed", async () => {
    const ref = await mountImport();
    let result: Promise<import("@/components/PdfImport").ImportBatchResult>;
    await act(async () => { result = ref.current!.importFiles([htmlFile("lesson-clean.html")], ""); });
    expect((await result!).results[0].ok).toBe(true);
    expect(dialog()).toBeNull();
    expect(created).toHaveLength(1);

    await act(async () => { result = ref.current!.importFiles([htmlFile("lesson-degraded.html")], ""); });
    await until(dialog);
    expect(created).toHaveLength(1);
    expect(dialog()!.textContent).toContain("Section 1 · Injective functions");
    await click(button("Import anyway"));
    await result!;
    expect(created).toHaveLength(2);
  });
});

describe("exporting with the preview", () => {
  const openExport = async () => {
    const { default: Library } = await import("@/components/Library");
    await render(createElement(Library));
    const card = host.querySelector('[data-id="a"], [data-item-id="a"]') ?? [...host.querySelectorAll("a, [role='button'], button")].find((e) => e.textContent?.includes("Algebra"));
    await act(async () => { card!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })); });
    await click(button(/Export as PDF/));
  };

  it("Cancel downloads nothing; going on renders and downloads once", async () => {
    const n = nb("notebook-degraded.json");
    checks.report = exportReport("Algebra.pdf", n.sections, { hidden: new Set(n.hidden), textboxes: textboxes(n) });
    await openExport();
    await until(dialog);
    expect(dialog()!.textContent).toContain("Page 1 · Question 1");
    await click(button("Cancel"));
    expect(rendered).toEqual([]);
    expect(downloads).toEqual([]);

    await openExport();
    await until(dialog);
    await click(button("Export anyway"));
    await until(() => downloads.length);
    expect(rendered).toEqual([["a"]]);
    expect(downloads).toEqual(["Algebra.pdf"]);
  });

  it("a clean export goes straight to the download", async () => {
    checks.report = { direction: "export", sourceName: "Algebra.pdf", totalPages: 1, pages: [{ index: 0, label: "Page 1" }], issues: [] };
    await openExport();
    await until(() => downloads.length);
    expect(dialog()).toBeNull();
    expect(downloads).toEqual(["Algebra.pdf"]);
  });
});

export type { NotebookEntity };
