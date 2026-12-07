// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotebookEntity } from "@/lib/types";

// The Library's search and sort survive a trip to Settings and back (PS-109): the sort is a lasting
// preference (localStorage, like the grid/list view); the search lasts the tab (sessionStorage,
// like the open folder), and clearing it or opening a folder forgets it.

const notebooks = [
  { id: "a", data: { title: "Algebra", createdAt: 20 } },
  { id: "b", data: { title: "Zoology", createdAt: 10 } },
] as NotebookEntity[];
// Only the notebook and folder lists answer; everything else is still loading.
vi.mock("dexie-react-hooks", () => ({
  useLiveQuery: (fn: unknown) => (typeof fn === "function" && ["listNotebooks", "listFolders"].includes(fn.name) ? fn() : undefined),
}));
const live = vi.hoisted(() => ({ notebooks: [] as unknown[] }));
vi.mock("@/lib/store", () => ({
  listNotebooks: () => live.notebooks, listFolders: () => [], sectionCountsByNotebook: vi.fn(), lastEditedTimes: vi.fn(),
  createNotebook: vi.fn(), createFolder: vi.fn(), deleteFolders: vi.fn(), restoreFolders: vi.fn(), moveItems: vi.fn(), setDeleted: vi.fn(), putEntities: vi.fn(),
}));
vi.mock("react-router", async (actual) => ({ ...(await actual<typeof import("react-router")>()), useNavigate: () => vi.fn() }));
vi.mock("@/lib/db", () => ({ db: {}, deviceId: () => "test" }));
vi.mock("@/components/SyncBadge", () => ({ SyncBadge: () => null }));

let root: Root | undefined;
let host: HTMLDivElement;
const mount = async () => {
  const { default: Library } = await import("@/components/Library");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(MemoryRouter, null, createElement(Library))));
};
const unmount = () => { act(() => root?.unmount()); host.remove(); root = undefined; };
const search = () => host.querySelector<HTMLInputElement>('input[type="search"]')!;
const sortSelect = () => host.querySelector<HTMLSelectElement>("select")!;
const type = (el: HTMLInputElement | HTMLSelectElement, value: string) => act(() => {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
});

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  localStorage.clear();
  sessionStorage.clear();
  live.notebooks = notebooks;
});
afterEach(() => { if (root) unmount(); vi.unstubAllGlobals(); });

describe("library search and sort across Settings and back", () => {
  it("restores both after the Library remounts", async () => {
    await mount();
    type(search(), "alg");
    type(sortSelect(), "title");
    unmount(); // to /settings
    await mount(); // and back, by the Library link or browser Back
    expect(search().value).toBe("alg");
    expect(sortSelect().value).toBe("title");
  });

  it("forgets the search when cleared, keeping the sort", async () => {
    await mount();
    type(search(), "alg");
    type(sortSelect(), "oldest");
    type(search(), "");
    expect(sessionStorage.getItem("padsync.library.query")).toBeNull();
    unmount();
    await mount();
    expect(search().value).toBe("");
    expect(sortSelect().value).toBe("oldest");
  });

  it("starts a new session with no search but the chosen sort, and ignores a bad stored sort", async () => {
    localStorage.setItem("padsync.library.sort", "title");
    await mount();
    expect(search().value).toBe("");
    expect(sortSelect().value).toBe("title");
    unmount();
    localStorage.setItem("padsync.library.sort", "bogus");
    await mount();
    expect(sortSelect().value).toBe("recent");
  });
});
