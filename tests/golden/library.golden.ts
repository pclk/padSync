import "fake-indexeddb/auto";
import { it } from "vitest";
import { archivedFolders, folderPath, formatEdited, isHidden, isWithin, selectNotebooks, sortFolders, type LibrarySort } from "@/lib/library";
import { bookProgress, onShelf } from "@/lib/reading";
import type { FolderEntity, NotebookEntity, ReadingData } from "@/lib/types";
import { rng, writeGolden } from "./write";

// The library's logic (src/lib/library.ts, the shelf and progress in src/lib/reading.ts), ported in
// ios/Packages/PadModel/Sources/PadModel/Library.swift.

const TITLES = ["Week 10 notes", "Week 2 notes", "week 2 notes", "Équations", "Equations", "alpha", "Alpha", "Beta",
  "CS1231S · Week 5 Reference", "MA1521 tutorial", "Zebra", "zebra", "Ångström", "100 problems", "9 problems", "", "Untitled notebook", "数学", "Δ notes"];

const nb = (id: string, title: string, createdAt: number, folderId?: string, reading?: Partial<ReadingData>): NotebookEntity =>
  ({ id, kind: "notebook", notebookId: id, parentId: "", hlc: "", deleted: 0, dirty: 0, data: { title, createdAt, ...(folderId ? { folderId } : {}), ...(reading ? { reading: reading as ReadingData } : {}) } });
const folder = (id: string, name: string, folderId?: string, archivedAt?: number): FolderEntity =>
  ({ id, kind: "folder", notebookId: id, parentId: "", hlc: "", deleted: 0, dirty: 0, data: { name, createdAt: 0, ...(folderId ? { folderId } : {}), ...(archivedAt ? { archivedAt } : {}) } });

it("writes library goldens", () => {
  const cases: { name: string; input: unknown; output: unknown }[] = [];
  const r = rng(7);
  for (let k = 0; k < 12; k++) {
    const notebooks = TITLES.map((t, i) => nb(`n${(i * 7 + k) % 23}-${i}`, t, 1_700_000_000_000 + Math.floor(r() * 5) * 1000, undefined));
    const edited: Record<string, number> = {};
    for (const n of notebooks) if (r() < 0.6) edited[n.id] = 1_700_000_000_000 + Math.floor(r() * 4) * 1000;
    const queries = ["", "week", " WEEK 2 ", "notes", "é", "zz", "1"];
    for (const sort of ["recent", "newest", "oldest", "title"] as LibrarySort[]) {
      const query = queries[(k + sort.length) % queries.length];
      const also = notebooks.filter(() => r() < 0.1).map((n) => n.id);
      const out = selectNotebooks(notebooks, query, sort, new Map(Object.entries(edited)), new Set(also)).map((n) => n.id);
      cases.push({ name: `select-${k}-${sort}`, input: { op: "select", notebooks: notebooks.map((n) => ({ id: n.id, title: n.data.title, createdAt: n.data.createdAt })), query, sort, edited, also }, output: out });
    }
  }
  const folders = [folder("a", "Week 10"), folder("b", "Week 2", "a"), folder("c", "week 2", "b"), folder("d", "Courses"), folder("e", "loop1", "f"), folder("f", "loop2", "e"), folder("g", "Ä"), folder("h", "A")];
  const map = new Map(folders.map((f) => [f.id, f]));
  cases.push({ name: "sortFolders", input: { op: "sortFolders", folders: folders.map((f) => ({ id: f.id, name: f.data.name, folderId: f.data.folderId ?? null })) }, output: sortFolders(folders).map((f) => f.id) });
  for (const id of ["c", "a", "e", "zzz"]) cases.push({ name: `path-${id}`, input: { op: "folderPath", id, folders: folders.map((f) => ({ id: f.id, name: f.data.name, folderId: f.data.folderId ?? null })) }, output: folderPath(id, map).map((f) => f.id) });
  for (const [id, anc] of [["c", "a"], ["a", "c"], ["e", "f"], ["d", "d"]]) cases.push({ name: `within-${id}-${anc}`, input: { op: "isWithin", id, ancestor: anc, folders: folders.map((f) => ({ id: f.id, name: f.data.name, folderId: f.data.folderId ?? null })) }, output: isWithin(id, anc, map) });
  const now = 1_765_000_000_000;
  for (const ago of [0, 59_999, 60_000, 3_599_999, 3_600_000, 86_399_999, 86_400_000, 172_800_000, 6 * 86_400_000, -5000]) {
    const text = formatEdited(now - ago, now);
    cases.push({ name: `edited-${ago}`, input: { op: "edited", at: now - ago, now }, output: text.startsWith("Edited ") && /\d+\/\d+\/\d+|[A-Z][a-z]{2} \d/.test(text) ? "date" : text });
  }
  const readings: (Partial<ReadingData> | undefined)[] = [undefined, { format: "epub", companion: true }, { format: "pdf", companion: true }, { format: "pdf", companion: true, shelf: true }, { format: "epub", companion: false, shelf: false }];
  readings.forEach((rd, i) => cases.push({ name: `shelf-${i}`, input: { op: "onShelf", reading: rd ?? null }, output: onShelf(rd ? { reading: rd as ReadingData } : { reading: undefined }) }));
  const progress: [Partial<ReadingData>, number, boolean][] = [[{ reached: 0 }, 10, false], [{ reached: 0 }, 10, true], [{ reached: 4 }, 10, false], [{ reached: 20 }, 10, false], [{ reached: 3, finishedAt: 5 }, 10, false], [{}, 1, false], [{ reached: -2 }, 5, false]];
  progress.forEach(([rd, total, opened], i) => {
    const p = bookProgress({ format: "epub", companion: true, ...rd } as ReadingData, total, opened);
    cases.push({ name: `progress-${i}`, input: { op: "bookProgress", reading: { format: "epub", companion: true, ...rd }, total, opened }, output: p });
  });
  // Year 1 is put away with what's in it; Year 2 stays, all but its finished course.
  const years = [folder("y1", "Year 1", undefined, 5), folder("s1", "Semester 1", "y1"), folder("cs", "CS1231S", "s1", 3), folder("y2", "Year 2"), folder("ma", "MA1521", "y2", 9), folder("t", "Tutorials", "ma"), folder("st", "ST2334", "y2")];
  const yearMap = new Map(years.map((f) => [f.id, f]));
  const plain = years.map((f) => ({ id: f.id, name: f.data.name, folderId: f.data.folderId ?? null, archivedAt: f.data.archivedAt ?? null }));
  const archived = archivedFolders(yearMap);
  cases.push({ name: "archivedFolders", input: { op: "archivedFolders", folders: plain }, output: [...archived].sort() });
  for (const [id, open] of [["", ""], ["y1", ""], ["cs", ""], ["st", ""], ["t", "y2"], ["cs", "y1"], ["cs", "s1"], ["t", "y1"], ["y1", "cs"], ["ma", "ma"], ["gone", ""]])
    cases.push({ name: `hidden-${id}-from-${open}`, input: { op: "isHidden", id, open, folders: plain }, output: isHidden(id, open, archived, yearMap) });
  writeGolden("library", { source: "src/lib/library.ts, src/lib/reading.ts" }, cases);
});
