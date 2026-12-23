// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Every way to act on an item in the web Library, as real events: each kind of item, in each view, with
// nothing, itself or others selected. The Mac's twin is mac/PadSyncMacTests/LibraryInteractionTests.swift.

const { went } = vi.hoisted(() => ({ went: [] as string[] }));
vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));
vi.mock("@/lib/pdf", () => ({ forgetPdf: vi.fn(async () => {}), sweepStoredPdfs: vi.fn(), cachePdf: vi.fn(), pdfEngine: vi.fn() }));
vi.mock("react-router", async (actual) => ({ ...(await actual<typeof import("react-router")>()), useNavigate: () => (to: string) => void went.push(to) }));
vi.mock("@/lib/course-jobs", async (actual) => ({ ...(await actual<typeof import("@/lib/course-jobs")>()), useCourseJobs: () => [] }));
vi.mock("@/components/SyncBadge", () => ({ SyncBadge: () => null }));
vi.mock("@/components/NotebookThumb", () => ({ NotebookThumb: () => null }));
vi.mock("@/components/ResumeBanner", () => ({ ResumeBanner: () => null, useResumeSession: () => null }));
vi.mock("@/components/DailySession", () => ({ DailySession: () => null }));
vi.mock("@/components/LibraryNav", async (actual) => ({ ...(await actual<typeof import("@/components/LibraryNav")>()), LibrarySidebar: () => null, CourseBanner: () => null }));

import Library from "@/components/Library";
import { db } from "@/lib/db";
import { createFolder, createNotebook, putEntities } from "@/lib/store";
import type { FolderEntity } from "@/lib/types";

let root: Root, host: HTMLElement;
let ids: Record<"course" | "folder" | "one" | "two" | "three", string>;

const settle = async (done: () => boolean = () => false, ms = 1500) => {
  const end = Date.now() + (done() ? 0 : ms);
  while (Date.now() < end && !done()) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
};
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });
const el = (id: string) => host.querySelector<HTMLElement>(`[data-item-id="${id}"]`)!;
const opener = (id: string) => el(id).querySelector<HTMLElement>("[data-opener]")!;
const check = (id: string) => el(id).querySelector<HTMLElement>('[role="checkbox"]')!;
const more = (id: string) => el(id).querySelector<HTMLElement>('[aria-label^="More actions"]')!;
const menu = () => host.querySelector<HTMLElement>('[role="menu"]');
const entries = () => Array.from(menu()?.querySelectorAll('[role="menuitem"]') ?? []).map((b) => b.querySelector("span")!.textContent);
const selection = () => Array.from(host.querySelectorAll<HTMLElement>("[data-selected]")).map((e) => e.dataset.itemId!).sort();
const bar = () => host.querySelector<HTMLElement>('[aria-label="Selection"]');
const barButtons = () => Array.from(bar()?.querySelectorAll("button") ?? []).map((b) => b.getAttribute("aria-label") ?? b.textContent);
const title = () => host.querySelector("#library-title")!.textContent;
const some = (...names: (keyof typeof ids)[]) => names.map((n) => ids[n]).sort();

type Keys = { shiftKey?: boolean; metaKey?: boolean };
/** A press as a browser sends it: the pointer first, then the click. */
const click = async (target: HTMLElement, keys: Keys = {}, detail = 1, pointerType = "mouse") => {
  await act(async () => {
    const down = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, ...keys });
    Object.defineProperty(down, "pointerType", { value: pointerType });
    target.dispatchEvent(down);
    target.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
  });
  await act(async () => { target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, detail, ...keys })); });
};
const doubleClick = async (target: HTMLElement, keys: Keys = {}) => {
  await click(target, keys, 1);
  await click(target, keys, 2);
  await act(async () => { target.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, detail: 2, ...keys })); });
};
const rightClick = (target: HTMLElement) => act(async () => { target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 40, clientY: 40 })); });
const key = (k: string, keys: Keys = {}, target: EventTarget = document.body) =>
  act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...keys })); });

beforeEach(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  window.matchMedia = ((q: string) => ({ matches: q.includes("min-width"), media: q, addEventListener() {}, removeEventListener() {} })) as never;
  Element.prototype.scrollIntoView = vi.fn();
  localStorage.clear();
  sessionStorage.clear();
  went.length = 0;
  await db.entities.clear();
  await db.events.clear();
  const course = await createFolder("Course");
  const row = (await db.entities.get(course)) as FolderEntity;
  await putEntities([{ ...row, data: { ...row.data, course: { code: "CS1" } } }]);
  const folder = await createFolder("Folder");
  const inFolder = await createNotebook("inside", [], undefined, undefined, undefined, folder);
  const [one, two, three] = [await createNotebook("one", []), await createNotebook("two", []), await createNotebook("three", [])];
  ids = { course, folder, one, two, three };
  void inFolder;
  localStorage.setItem("padsync.library.sort", "title");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const show = async (view: "grid" | "list") => {
  localStorage.setItem("padsync.library.view", view);
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(Library))));
  await settle(() => host.querySelectorAll("[data-item-id]").length === 5);
  expect(host.querySelectorAll("[data-item-id]").length).toBe(5);
};

describe.each(["grid", "list"] as const)("the web Library, %s", (view) => {
  it("⋯ opens on the first press and closes on the second, whatever is selected", async () => {
    await show(view);
    for (const name of ["course", "folder", "one"] as const) {
      const other = name === "one" ? "two" : "one";
      for (const chosen of [[], [name], [other], [name, other]] as (keyof typeof ids)[][]) {
        await key("Escape");
        for (const c of chosen) await click(check(ids[c]));
        const before = selection();
        expect(before).toEqual(some(...chosen));
        await click(more(ids[name]));
        expect(entries()).toContain(chosen.length === 2 ? "Delete 2 items" : "Delete");
        expect(more(ids[name]).getAttribute("aria-expanded")).toBe("true");
        await click(more(ids[name]));
        expect(menu()).toBeNull();
        expect(selection()).toEqual(before);
      }
    }
    await key("Escape");
    await click(more(ids.one));
    await click(more(ids.folder));
    expect(entries()).toContain("Archive");
    expect(host.querySelectorAll('[role="menu"]').length).toBe(1);
    await key("Escape", {}, menu()!);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(more(ids.folder));
  });

  it("the New button toggles too", async () => {
    await show(view);
    const button = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "New")!;
    await click(button);
    expect(entries()).toEqual(["Notebook", "Course", "Folder"]);
    await click(button);
    expect(menu()).toBeNull();
  });

  it("right-click acts without selecting, so the next click still opens", async () => {
    await show(view);
    await rightClick(el(ids.folder));
    expect(entries()).toContain("Delete");
    expect(selection()).toEqual([]);
    expect(bar()).toBeNull();
    await key("Escape", {}, menu()!);
    await click(opener(ids.folder));
    await settle(() => title() === "Folder");
    expect(title()).toBe("Folder");
  });

  it("a click opens; while selecting it adds and removes, by mouse and by touch alike", async () => {
    for (const pointer of ["mouse", "touch"]) {
      await show(view);
      await click(check(ids.one), {}, 1, pointer);
      await click(opener(ids.two), {}, 1, pointer);
      expect(selection()).toEqual(some("one", "two"));
      await click(opener(ids.one), {}, 1, pointer);
      await click(opener(ids.two), {}, 1, pointer);
      expect(selection()).toEqual([]);
      expect(bar()).toBeNull();
    }
    await click(opener(ids.one), { metaKey: true });
    await click(opener(ids.two), { shiftKey: true });
    // Sorted by title: one, three, two.
    expect(selection()).toEqual(some("one", "three", "two"));
    await click(check(ids.folder), { shiftKey: true });
    expect(selection()).toEqual(some("folder", "one", "three", "two"));
  });

  it("a double-click opens a folder once, and with ⌘ only selects", async () => {
    await show(view);
    await click(opener(ids.folder));
    await settle(() => title() === "Folder");
    // The second click of a double-click lands on what is there now.
    await click(host.querySelector<HTMLElement>("[data-opener]")!, {}, 2);
    expect(title()).toBe("Folder");
    expect(readOpened()).toBe(null);
    await key("ArrowUp", { metaKey: true });
    await settle(() => title() === "Library");
    await doubleClick(opener(ids.folder), { metaKey: true });
    expect(title()).toBe("Library");
    await click(check(ids.one));
    await doubleClick(opener(ids.folder));
    await settle(() => title() === "Folder");
    expect(title()).toBe("Folder");
  });

  it("the bar offers only what the selection can do", async () => {
    await show(view);
    await click(check(ids.one));
    expect(barButtons()).toEqual(["Select all", "Move to…", "New folder", "Export PDF", "Delete", "Clear selection"]);
    await click(check(ids.folder));
    await click(check(ids.one));
    expect(barButtons()).toEqual(["Select all", "Move to…", "New folder", "Archive", "Delete", "Clear selection"]);
    await click(Array.from(bar()!.querySelectorAll("button")).find((b) => b.textContent === "Archive")!);
    await settle(() => !el(ids.folder));
    expect(el(ids.folder)).toBeNull();
    expect(bar()).toBeNull();
    await key("z", { metaKey: true });
    await settle(() => !!el(ids.folder));
    expect(el(ids.folder)).not.toBeNull();
  });

  it("⌘↑ goes up and moves nothing, ⌘↓ and Return open", async () => {
    await show(view);
    await click(check(ids.folder));
    await key("ArrowDown", { metaKey: true });
    await settle(() => title() === "Folder");
    expect(title()).toBe("Folder");
    const inside = await settle(() => !!host.querySelector("[data-item-id]")).then(() => host.querySelector<HTMLElement>("[data-item-id]")!.dataset.itemId!);
    await click(check(inside));
    await key("ArrowUp", { metaKey: true });
    await settle(() => title() === "Library");
    await tick();
    expect(((await db.entities.get(inside)) as FolderEntity).data.folderId).toBe(ids.folder);
    await click(check(ids.folder));
    await key("Enter");
    await settle(() => title() === "Folder");
    expect(title()).toBe("Folder");
  });
});

const readOpened = () => localStorage.getItem("padsync.library.recentOpened");
