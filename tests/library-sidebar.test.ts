// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { createFolder, listFolders, newEntity, putEntities } from "@/lib/store";
import type { FolderEntity, NotebookEntity, SourceEntity, SourceState } from "@/lib/types";

vi.mock("@/lib/sync", async (actual) => ({ ...(await actual<typeof import("@/lib/sync")>()), requestSync: vi.fn(), requestEditSync: vi.fn() }));
vi.mock("@/components/SyncBadge", () => ({ SyncBadge: () => null }));
import { LibrarySidebar } from "@/components/LibraryNav";
import SourcesView from "@/components/sources/SourcesView";

// Sources belong to a course: the sidebar has no Sources row of its own. A course's row counts the
// files that need you, and /sources without a course opens the Library.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let box: HTMLElement;
beforeEach(async () => {
  await db.entities.clear();
  // jsdom has no matchMedia; the Sources page asks it how wide the window is.
  window.matchMedia = ((media: string) => ({ media, matches: false, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  box.remove();
});

/** Renders, then lets IndexedDB answer until `done` holds. */
async function show(node: ReactNode, done: () => boolean) {
  await act(async () => root.render(node));
  await until(done);
}
async function until(done: () => boolean, ms = 3000) {
  for (const end = Date.now() + ms; !done() && Date.now() < end; ) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(done()).toBe(true);
}

async function course(name: string, states: SourceState[]) {
  const id = await createFolder(name);
  const row = (await db.entities.get(id)) as FolderEntity;
  await putEntities([
    { ...row, data: { ...row.data, course: { code: name.split(" ")[0] } } },
    ...states.map((state, i) => newEntity<"source", SourceEntity["data"]>("source", id, "", {
      name: `${i}.pdf`, path: `${i}.pdf`, class: "readable", origin: "folder", fingerprint: `${id}${i}`, size: 1, modifiedAt: 1, state, addedAt: 1, seenAt: 1,
    })),
  ]);
  return id;
}

const sidebar = (folders: FolderEntity[], busy: string[] = [], books: { recent?: NotebookEntity[]; ipad?: NotebookEntity } = {}) => createElement(MemoryRouter, null, createElement(LibrarySidebar, {
  folders, path: [], shelf: false, busyCourses: new Set(busy), sync: false, dropTarget: null,
  onOpen: () => {}, onNewCourse: () => {}, onNewFolder: () => {}, ...books,
}));
const row = (name: string) => box.querySelector(`button[title="${name}"]`)!;
const waiting = (name: string) => row(name).querySelector('[aria-label$="waiting"]');

describe("the library's sidebar", () => {
  it("counts each course's new, changed and failed files, and follows them", async () => {
    const maths = await course("MA1522 Linear algebra", ["new", "new", "failed", "processed", "deleted"]);
    await course("CS1231S Discrete", ["processed"]);
    await createFolder("Admin");
    await show(sidebar(await listFolders()), () => !!waiting("MA1522 Linear algebra"));
    expect(waiting("MA1522 Linear algebra")!.textContent).toBe("3");
    expect(row("MA1522 Linear algebra").querySelector("[title]")!.getAttribute("title")).toBe("Files: 2 new · 1 failed");
    expect(waiting("CS1231S Discrete")).toBeNull();
    expect(waiting("Admin")).toBeNull();

    // Processing the last of them clears the count.
    const rows = (await db.entities.where("[notebookId+kind]").equals([maths, "source"]).toArray()) as SourceEntity[];
    await putEntities(rows.filter((s) => s.data.state !== "deleted").map((s) => ({ ...s, data: { ...s.data, state: "processed" as const } })));
    await until(() => !waiting("MA1522 Linear algebra"));
  });

  it("shows the spinner instead of the count while a job runs", async () => {
    const id = await course("MA1522 Linear algebra", ["new"]);
    const folders = await listFolders();
    await show(sidebar(folders), () => !!waiting("MA1522 Linear algebra"));
    await show(sidebar(folders, [id]), () => row("MA1522 Linear algebra").textContent!.includes("Working on the Mac"));
    expect(waiting("MA1522 Linear algebra")).toBeNull();
  });

  it("says which course or folder each of several notebooks with one name is in", async () => {
    const maths = await course("MA1522 Linear algebra", []);
    const discrete = await course("CS1231S Discrete", []);
    const admin = await createFolder("Admin");
    const book = (id: string, title: string, folderId = "") => newEntity<"notebook", NotebookEntity["data"]>("notebook", id, "", { title, folderId, createdAt: 1 }, id) as NotebookEntity;
    const books = { ipad: book("i", "Logic", maths), recent: [book("a", "Logic", discrete), book("b", "Logic", admin), book("c", "Logic"), book("d", "Graphs", maths)] };
    const link = (id: string) => box.querySelector<HTMLElement>(`a[href="/notebook?id=${id}"]`)!;
    await show(sidebar(await listFolders(), [], books), () => !!link("a"));
    const lines = (id: string) => [...link(id).querySelectorAll(".truncate")].map((e) => e.textContent);
    expect(lines("i")).toEqual(["On your iPad · MA1522", "Logic"]);
    expect(lines("a")).toEqual(["CS1231S", "Logic"]);
    expect(link("a").title).toBe("CS1231S: Logic");
    expect(lines("b")).toEqual(["Admin", "Logic"]);
    expect(lines("c")).toEqual(["Library", "Logic"]);
    // A name of its own needs no second line.
    expect(lines("d")).toEqual(["Graphs"]);
    expect(link("d").title).toBe("Graphs");
  });

  it("has no Sources row", async () => {
    await course("MA1522 Linear algebra", []);
    await show(sidebar(await listFolders()), () => !!row("MA1522 Linear algebra"));
    expect(box.querySelector('a[href^="/sources"]')).toBeNull();
  });
});

describe("/sources", () => {
  const Where = () => createElement("p", { id: "where" }, useLocation().pathname);
  const at = (url: string) => createElement(MemoryRouter, { initialEntries: [url] }, createElement(Routes, null,
    createElement(Route, { path: "/sources", element: createElement(SourcesView) }),
    createElement(Route, { path: "/", element: createElement(Where) })));

  it("opens the Library when no course is named", async () => {
    await show(at("/sources"), () => box.querySelector("#where")?.textContent === "/");
  });

  it("says so when the course isn't here, with the way back", async () => {
    await show(at("/sources?course=gone"), () => box.textContent!.includes("This course isn't here"));
    const back = [...box.querySelectorAll("button")].find((b) => b.textContent === "Back to Library")!;
    await act(async () => back.click());
    await until(() => box.querySelector("#where")?.textContent === "/");
  });
});
