import "fake-indexeddb/auto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { buildDailySession } from "@/lib/daily-session";
import { archivedFolders, folderOf, folderPath, isHidden, isWithin, sortFolders } from "@/lib/library";
import { createFolder, createNotebook, deleteFolder, listCurrentNotebooks, listFolders, listNotebooks, moveToFolder, setArchived, updateData } from "@/lib/store";
import type { FolderData, FolderEntity, NotebookEntity } from "@/lib/types";

const live = vi.hoisted(() => ({ values: [] as unknown[], call: 0 }));
vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));
vi.mock("dexie-react-hooks", () => ({ useLiveQuery: () => live.values[live.call++ % 5] }));
vi.mock("react-router", async (actual) => ({ ...(await actual<typeof import("react-router")>()), useNavigate: () => vi.fn() }));
vi.mock("@/components/SyncBadge", () => ({ SyncBadge: () => null }));
import Library, { continueNotebooks, MoveDialog, NewCourseDialog } from "@/components/Library";

const folder = (id: string, name: string, folderId?: string) => ({ id, kind: "folder", data: { name, createdAt: 1, ...(folderId ? { folderId } : {}) } }) as FolderEntity;
const nb = (id: string, title: string, folderId?: string) => ({ id, kind: "notebook", data: { title, createdAt: 1, ...(folderId ? { folderId } : {}) } }) as NotebookEntity;

beforeEach(async () => {
  await db.entities.clear();
  await db.events.clear();
  live.call = 0;
  sessionStorage.clear();
});

describe("folder helpers", () => {
  const map = new Map([folder("a", "Year 1"), folder("b", "Physics", "a"), folder("c", "Waves", "b")].map((f) => [f.id, f]));
  it("walks the path from the top level and finds descendants", () => {
    expect(folderPath("c", map).map((f) => f.id)).toEqual(["a", "b", "c"]);
    expect(folderPath("", map)).toEqual([]);
    expect(isWithin("c", "a", map)).toBe(true);
    expect(isWithin("a", "c", map)).toBe(false);
  });
  it("treats a missing folder as the top level and survives a cycle", () => {
    expect(folderOf(nb("n", "x", "gone"), map)).toBe("");
    const loop = new Map([folder("x", "X", "y"), folder("y", "Y", "x")].map((f) => [f.id, f]));
    expect(folderPath("x", loop).length).toBe(2);
  });
  it("sorts folder names naturally", () => {
    expect(sortFolders([folder("1", "Week 10"), folder("2", "Week 2")]).map((f) => f.data.name)).toEqual(["Week 2", "Week 10"]);
  });
});

describe("folder store", () => {
  it("creates notebooks and folders inside folders and moves them", async () => {
    const parent = await createFolder("Year 1");
    const child = await createFolder("Physics", parent);
    const id = await createNotebook("Mechanics", [], undefined, undefined, undefined, child);
    expect(((await db.entities.get(id)) as NotebookEntity).data.folderId).toBe(child);
    await moveToFolder([(await db.entities.get(id)) as NotebookEntity], "");
    expect(((await db.entities.get(id)) as NotebookEntity).data).not.toHaveProperty("folderId");
  });
  it("deleting a folder moves its contents up a level and keeps them", async () => {
    const parent = await createFolder("Year 1");
    const child = await createFolder("Physics", parent);
    const inner = await createFolder("Waves", child);
    const id = await createNotebook("Mechanics", [], undefined, undefined, undefined, child);
    await deleteFolder((await db.entities.get(child)) as FolderEntity);
    expect((await listFolders()).map((f) => f.id).sort()).toEqual([parent, inner].sort());
    expect(((await db.entities.get(inner)) as FolderEntity).data.folderId).toBe(parent);
    expect((await listNotebooks()).find((n) => n.id === id)?.data.folderId).toBe(parent);
  });
});

describe("archived folders", () => {
  it("takes what's inside along, and shows it again only from in there", () => {
    const map = new Map([{ ...folder("y1", "Year 1"), data: { name: "Year 1", createdAt: 1, archivedAt: 5 } } as FolderEntity, folder("cs", "CS1231S", "y1"), folder("y2", "Year 2")].map((f) => [f.id, f]));
    const archived = archivedFolders(map);
    expect([...archived].sort()).toEqual(["cs", "y1"]);
    expect(isHidden("cs", "", archived, map)).toBe(true);
    expect(isHidden("cs", "y2", archived, map)).toBe(true);
    expect(isHidden("cs", "y1", archived, map)).toBe(false);
    expect(isHidden("y2", "", archived, map)).toBe(false);
  });

  it("is written on the folder alone, leaves pickers and Today, and comes back unchanged", async () => {
    const id = await createFolder("CS1231S");
    await updateData<FolderData>(id, (d) => ({ ...d, course: { code: "CS1231S" } }));
    const inner = await createFolder("Week 1", id);
    const notes = await createNotebook("Proofs", [], undefined, undefined, undefined, inner);
    const loose = await createNotebook("Scratch");
    const before = (await db.entities.get(id))!.data;
    const courses = async () => (await buildDailySession(1_765_000_000_000)).activities.map((a) => a.courseCode);
    expect(await courses()).toEqual(["CS1231S"]);

    expect(await setArchived([id, notes, "gone"], true)).toEqual([id]);
    expect(((await db.entities.get(id)) as FolderEntity).data.archivedAt).toBeGreaterThan(0);
    expect(((await db.entities.get(inner)) as FolderEntity).data).not.toHaveProperty("archivedAt");
    expect((await listCurrentNotebooks()).map((n) => n.id)).toEqual([loose]);
    expect(await courses()).toEqual([""]);
    expect(await setArchived([id], true)).toEqual([]);

    expect(await setArchived([id], false)).toEqual([id]);
    expect((await db.entities.get(id))!.data).toEqual(before);
    expect((await listCurrentNotebooks()).map((n) => n.id).sort()).toEqual([loose, notes].sort());
  });

  describe("in the library", () => {
    const old = { ...folder("old", "CS1231S"), data: { name: "CS1231S", createdAt: 1, archivedAt: 5 } } as FolderEntity;
    const folders = [old, folder("w1", "Proof week", "old"), folder("live", "CS2040S")];
    const notebooks = [nb("n1", "Proof notes", "w1"), nb("n2", "Proof of heaps", "live"), nb("n3", "Loose")];
    const render = () => { live.call = 0; live.values = [notebooks, new Map(), undefined, new Map(), folders]; return renderToStaticMarkup(createElement(Library)); };
    it("leaves the lists, the sidebar and Continue, with the Archive one step away", () => {
      const html = render();
      expect(html).toContain("CS2040S");
      expect(html).toContain("Archive</button>");
      expect(html).not.toContain("CS1231S");
      expect(html).not.toContain("Proof notes");
    });
    it("is out of search, unless you search inside it", () => {
      sessionStorage.setItem("padsync.library.query", "proof");
      const everywhere = render();
      expect(everywhere).toContain("Proof of heaps");
      expect(everywhere).not.toContain("Proof notes");
      expect(everywhere).not.toContain("Proof week");
      sessionStorage.setItem("padsync.library.folder", "old");
      const within = render();
      expect(within).toContain("Proof notes");
      expect(within).toContain("Proof week");
      expect(within).toContain("“CS1231S” is archived");
    });
    it("is listed in the Archive, to open or bring back", () => {
      sessionStorage.setItem("padsync.library.folder", "archive");
      const list = render().match(/<ul aria-label="Archived folders"[\s\S]*?<\/ul>/)?.[0] ?? "";
      expect(list).toContain("CS1231S");
      expect(list).toContain("1 item");
      expect(list).toContain("Unarchive");
      expect(list).not.toContain("Proof week");
    });
  });
});

describe("library folders view", () => {
  const folders = [folder("a", "Year 1"), folder("b", "Physics", "a")];
  const notebooks = [nb("n1", "Top notebook"), nb("n2", "Mechanics", "b")];
  const render = () => { live.call = 0; return renderToStaticMarkup(createElement(Library)); };
  it("shows only top-level folders and notebooks in the main lists, while Continue surfaces recents across folders", () => {
    live.values = [notebooks, new Map(), undefined, new Map(), folders];
    const html = render();
    const foldersList = html.match(/<ul aria-label="Folders"[\s\S]*?<\/ul>/)?.[0] ?? "";
    const notebooksList = html.match(/<ul aria-label="Notebooks"[\s\S]*?<\/ul>/)?.[0] ?? "";
    const continueList = html.match(/<ul aria-label="Continue"[\s\S]*?<\/ul>/)?.[0] ?? "";
    expect(foldersList).toContain("Year 1");
    expect(foldersList).not.toContain("Physics");
    expect(notebooksList).toContain("Top notebook");
    expect(notebooksList).not.toContain("Mechanics");
    expect(continueList).toContain("Top notebook");
    expect(continueList).toContain("Mechanics");
  });
  it("opens the remembered folder with a breadcrumb and no duplicate Back link", () => {
    sessionStorage.setItem("padsync.library.folder", "b");
    live.values = [notebooks, new Map(), undefined, new Map(), folders];
    const html = render();
    expect(html).toContain("Mechanics");
    expect(html).not.toContain("Top notebook");
    expect(html).toContain("Library");
    expect(html).toContain("Year 1");
    expect(html).not.toContain("Back to Year 1");
  });
  it("lists courses apart from folders, each with a way to its sources", () => {
    const course = { ...folder("cs", "CS2040S Data Structures"), data: { name: "CS2040S Data Structures", createdAt: 1, course: { code: "CS2040S" } } } as FolderEntity;
    live.values = [notebooks, new Map(), undefined, new Map(), [...folders, course]];
    const html = render();
    const coursesList = html.match(/<ul aria-label="Courses"[\s\S]*?<\/ul>/)?.[0] ?? "";
    const foldersList = html.match(/<ul aria-label="Folders"[\s\S]*?<\/ul>/)?.[0] ?? "";
    expect(coursesList).toContain("CS2040S Data Structures");
    expect(coursesList).toContain('href="/sources?course=cs"');
    expect(foldersList).not.toContain("CS2040S");
    expect(foldersList).toContain("Year 1");
  });
  it("ranks the Continue row by most recently opened or edited across folders (up to 4)", () => {
    const many = [nb("n1", "One"), nb("n2", "Two", "a"), nb("n3", "Three", "b"), nb("n4", "Four"), nb("n5", "Five", "a")];
    const edited = new Map([["n1", 10], ["n2", 50], ["n3", 30], ["n4", 20], ["n5", 40]]);
    const opened = new Map([["n4", 100]]);
    expect(continueNotebooks(many, edited, opened, 4).map((n) => n.id)).toEqual(["n4", "n2", "n5", "n3"]);
  });
  it("renders NewCourseDialog with course name, code and Mac folder path", () => {
    const html = renderToStaticMarkup(createElement(NewCourseDialog, { onCancel: () => {}, onCreate: () => {} }));
    expect(html).toContain("New course");
    expect(html).toContain("Course name");
    expect(html).toContain("Course code");
    expect(html).toContain("~/padSync/Courses/");
  });
  it("move dialog leaves out the folder itself and folders inside it", () => {
    const html = renderToStaticMarkup(createElement(MoveDialog, { items: [folders[0]], folders, onCancel: () => {}, onMove: () => {} }));
    expect(html).toContain("Library (top level)");
    expect(html).not.toContain("Physics");
  });
});
