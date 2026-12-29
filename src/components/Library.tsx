import PdfImport, { dragHasFiles, type PdfImportHandle } from "./PdfImport";
import { EmptyLine, SkeletonRows, UndoToast } from "./Quiet";
import { Link, useLocation, useNavigate } from "react-router";
import { forgetPdf, sweepStoredPdfs } from "@/lib/pdf";

import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type DragEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import {
  archivedFolders, folderOf, folderPath, formatEdited, isHidden, isWithin, itemName, movable, parentFolder, rangeIds, selectNotebooks, sortFolders, twinPlaces,
  type LibraryItem, type LibrarySort,
} from "@/lib/library";
import { useLiveQuery } from "dexie-react-hooks";
import { db, deviceId } from "@/lib/db";
import { studyTitle } from "@/lib/weekly-pages";
import {
  createFolder, createNotebook, deleteFolders, lastEditedTimes, listFolders, listNotebooks, moveItems, putEntities, restoreFolders, sectionCountsByNotebook,
  setArchived, setDeleted as setEntitiesDeleted,
} from "@/lib/store";
import type { FolderEntity, NotebookEntity, PresenceEntity, SectionData } from "@/lib/types";
import { SyncBadge } from "./SyncBadge";
import { Icon, Logo, type IconName } from "./Icons";
import { Dialog } from "./Dialog";
import { NewNotebookDialog } from "./PaperPicker";
import { blankPage, lastPaper, rememberPaper, type PaperChoice } from "@/lib/paper";
import { NotebookThumb } from "./NotebookThumb";
import { deferredAction } from "@/lib/deferred";
import { COURSE_RE, suggestCode } from "@/lib/sources";
import { useMarquee, type MarqueeMode } from "./useMarquee";
import { FidelityPreviewDialog } from "./FidelityPreviewDialog";
import type { ConversionReport } from "@/lib/fidelity";
import { downloadFile } from "@/lib/download";
import { CodePracticeList } from "./CodePracticeList";
import { jobLabels, useCourseJobs } from "@/lib/course-jobs";
import { ARCHIVE, BOOKS, CourseBanner, FOLDER_KEY, LibrarySidebar, sourcesHref } from "./LibraryNav";
import { ArchiveList } from "./ArchiveList";
import { Bookshelf } from "./Bookshelf";
import { classicFile } from "@/lib/classics";
import { onShelf } from "@/lib/reading";
import { updateData } from "@/lib/store";
import { ResumeBanner, useResumeSession } from "./ResumeBanner";
const PhoneCapture = lazy(() => import("./PhoneCapture").then((m) => ({ default: m.PhoneCapture })));

/** How long the "Undo" toast stays; a notebook delete is only written after it. */
export const UNDO_MS = 6000;

/** The open folder is kept for the tab, so coming back from a notebook lands in the same folder. */
const VIEW_KEY = "padsync.library.view";
/** The sort is a lasting preference, like the view; the search lasts the tab, like the open folder. */
const SORT_KEY = "padsync.library.sort";
const QUERY_KEY = "padsync.library.query";
const SORTS: readonly LibrarySort[] = ["recent", "newest", "oldest", "title"];
const OPENED_KEY = "padsync.library.recentOpened";
const DRAG_TYPE = "application/x-padsync-items";
const LONG_PRESS_MS = 480;
type Item = LibraryItem;
type View = "grid" | "list";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
/** The width at which the sidebar stays open beside the library instead of being a drawer (Tailwind's md). */
const WIDE = "(min-width: 768px)";
const subscribeWide = (fn: () => void) => { const m = matchMedia(WIDE); m.addEventListener("change", fn); return () => m.removeEventListener("change", fn); };
const readStore = (key: string) => { try { return sessionStorage.getItem(key); } catch { return null; } };
const readLocal = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };

/** Recently opened notebook timestamps stored locally for the Continue row. */
export function readRecentOpened(): Map<string, number> {
  try {
    const raw = localStorage.getItem(OPENED_KEY);
    if (!raw) return new Map();
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return new Map(Object.entries(parsed).filter((e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1])));
  } catch {
    return new Map();
  }
}

export function recordRecentOpened(id: string, at = Date.now()): Map<string, number> {
  const map = readRecentOpened();
  map.set(id, at);
  const top = [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 24);
  const next = new Map(top);
  try { localStorage.setItem(OPENED_KEY, JSON.stringify(Object.fromEntries(top))); } catch {}
  return next;
}

/** The 3–4 notebooks opened or edited last across every folder, for the Continue row. */
export function continueNotebooks(
  notebooks: readonly NotebookEntity[],
  edited: ReadonlyMap<string, number> | undefined,
  opened: ReadonlyMap<string, number>,
  limit = 4,
): NotebookEntity[] {
  const rank = (nb: NotebookEntity) => Math.max(opened.get(nb.id) ?? 0, edited?.get(nb.id) ?? nb.data.createdAt);
  return [...notebooks]
    .sort((a, b) => rank(b) - rank(a) || a.id.localeCompare(b.id))
    .slice(0, limit);
}

export default function Library() {
  const navigate = useNavigate();
  // Kept across Settings and back (PS-109): the Library remounts on every return.
  const [query, setQueryState] = useState(() => readStore(QUERY_KEY) ?? "");
  const setQuery = (q: string) => {
    setQueryState(q);
    try { if (q) sessionStorage.setItem(QUERY_KEY, q); else sessionStorage.removeItem(QUERY_KEY); } catch {}
  };
  const [sort, setSortState] = useState<LibrarySort>(() => {
    const saved = readLocal(SORT_KEY) as LibrarySort | null;
    return saved && SORTS.includes(saved) ? saved : "recent";
  });
  const setSort = (s: LibrarySort) => { setSortState(s); try { localStorage.setItem(SORT_KEY, s); } catch {} };
  const [view, setViewState] = useState<View>(() => (readLocal(VIEW_KEY) === "list" ? "list" : "grid"));
  const setView = (v: View) => { setViewState(v); try { localStorage.setItem(VIEW_KEY, v); } catch {} };
  const [busy, setBusy] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const pending = useRef(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const wide = useSyncExternalStore(subscribeWide, () => matchMedia(WIDE).matches, () => false);
  const [navOpen, setNavOpen] = useState(false);
  const [opened, setOpened] = useState<Map<string, number>>(() => readRecentOpened());
  const markOpened = (id: string) => setOpened(recordRecentOpened(id));
  const mainRef = useRef<HTMLElement>(null);
  const pdf = useRef<PdfImportHandle>(null);
  const [error, setError] = useState("");
  const mutate = async (action: () => Promise<void>) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try { await action(); }
    catch { setError("Could not save your change on this device. Please try again."); }
    finally { pending.current = false; setBusy(false); }
  };

  const [folder, setFolderState] = useState(() => readStore(FOLDER_KEY) ?? "");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const anchor = useRef<string | null>(null);
  const [selectMode, setSelectMode] = useState(false);
  const clearSelection = () => { setSelected(new Set()); anchor.current = null; setSelectMode(false); };
  const setFolder = (id: string) => {
    setFolderState(id);
    setNavOpen(false);
    setQuery("");
    clearSelection();
    try { sessionStorage.setItem(FOLDER_KEY, id); } catch {}
  };

  const [renaming, setRenaming] = useState<Item | null>(null);
  // `under`: the folder a new folder or course goes in, when it isn't the open one (the sidebar's +).
  const { state } = useLocation();
  const [naming, setNaming] = useState<{ group?: string[]; under?: string } | null>(state?.create === "folder" ? { under: "" } : null);
  const [creatingCourse, setCreatingCourse] = useState<{ under?: string } | null>(state?.create === "course" ? { under: "" } : null);
  useEffect(() => {
    if (state?.create) navigate("/", { replace: true, state: null });
  }, [state, navigate]);
  const [creatingNotebook, setCreatingNotebook] = useState<{ under?: string } | null>(null);
  const [newMenu, setNewMenu] = useState<{ x: number; y: number; from: HTMLElement } | null>(null);
  const [moving, setMoving] = useState<string[] | null>(null);
  const [deleting, setDeleting] = useState<string[] | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; ids: string[]; from?: HTMLElement } | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const dragging = useRef<string[]>([]);
  // Cut and paste moves without dragging: cut here, open the destination, paste.
  const [cut, setCut] = useState<string[] | null>(null);
  const [toast, setToast] = useState<{ key: number; message: string; undo?: () => Promise<void> } | null>(null);
  const showToast = (message: string, undo?: () => Promise<void>) => setToast((t) => ({ key: (t?.key ?? 0) + 1, message, undo }));
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast((t) => (t?.key === toast.key ? null : t)), UNDO_MS);
    return () => clearTimeout(id);
  }, [toast]);

  // Notebooks being deleted are hidden until the undo window closes; only then is the delete
  // written, so undo never reaches sync (the server removes stored PDFs as soon as it sees one).
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const commitDelete = async (nbs: NotebookEntity[]) => {
    const ids = new Set(nbs.map((n) => n.id));
    setHidden((h) => new Set([...h].filter((id) => !ids.has(id))));
    try {
      const rows = (await db.entities.bulkGet(nbs.map((n) => n.id))).map((r, i) => (r as NotebookEntity | undefined) ?? nbs[i]);
      await putEntities(rows.map((r) => ({ ...r, deleted: 1 as const })));
    } catch {
      setError(nbs.length === 1 ? `Could not delete “${nbs[0].data.title}” on this device. Please try again.` : "Could not delete those notebooks on this device. Please try again.");
      return;
    }
    // The server removes stored PDFs of deleted notebooks; this device's copy goes now.
    const secs = (await Promise.all(nbs.map((nb) => db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()))).flat();
    for (const id of new Set(secs.flatMap((s) => (s.data as SectionData).pdf?.documentId ?? []))) await forgetPdf(id).catch(() => {});
  };
  const [deletion] = useState(() => deferredAction(commitDelete, UNDO_MS));
  // Leaving the library or closing the tab ends the undo window early.
  useEffect(() => {
    const flush = () => void deletion.flush();
    window.addEventListener("pagehide", flush);
    return () => { window.removeEventListener("pagehide", flush); flush(); };
  }, [deletion]);
  // Clears stored PDFs of notebooks deleted on any device, including before this fix shipped.
  useEffect(() => { void sweepStoredPdfs(); }, []);
  const rows = useLiveQuery(listNotebooks, []);
  const notebooks = useMemo(() => rows?.map(n => {
    const title = studyTitle(n.data);
    return title === n.data.title ? n : { ...n, data: { ...n.data, title } };
  }), [rows]);
  // Page counts from the index alone, not every section's body.
  const counts = useLiveQuery(sectionCountsByNotebook, []);
  const ipad = useLiveQuery(async () => {
    const ps = (await db.entities.where("kind").equals("presence").toArray()) as PresenceEntity[];
    return ps.filter((p) => p.data.deviceKind === "ipad" && p.data.device !== deviceId()).sort((a, b) => b.data.at - a.data.at)[0];
  }, []);
  const edited = useLiveQuery(() => lastEditedTimes(), []);
  const folders = useLiveQuery(listFolders, []);
  // Course jobs on the Mac (src/lib/course-jobs.ts), shown on their course's folder.
  const courseJobs = useCourseJobs();
  // "Edited 5 min ago" has to keep counting while the library sits open.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  const all = useMemo(() => (hidden.size ? notebooks?.filter((n) => !hidden.has(n.id)) : notebooks), [notebooks, hidden]);
  // Books sit on their own shelf (Bookshelf.tsx); everything else in the library is about notebooks.
  const live = useMemo(() => all?.filter((n) => !onShelf(n.data)), [all]);
  const books = useMemo(() => all?.filter((n) => onShelf(n.data)), [all]);
  const shelf = folder === BOOKS, archive = folder === ARCHIVE;
  const byId = useMemo(() => new Map((folders ?? []).map((f) => [f.id, f])), [folders]);
  const archived = useMemo(() => archivedFolders(byId), [byId]);
  const items = useMemo(() => new Map<string, Item>([...(folders ?? []), ...(all ?? [])].map((i) => [i.id, i])), [folders, all]);
  // Precompute child counts per folder in a single O(N + F) pass instead of O(F * (N + F)).
  const childCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const n of live ?? []) {
      const f = folderOf(n, byId);
      if (f) m.set(f, (m.get(f) ?? 0) + 1);
    }
    for (const fl of folders ?? []) {
      const f = folderOf(fl, byId);
      if (f && !isHidden(fl.id, f, archived, byId)) m.set(f, (m.get(f) ?? 0) + 1);
    }
    return m;
  }, [live, folders, byId, archived]);
  // A folder deleted on another device drops back to the top level.
  const current = byId.has(folder) ? folder : "";
  const path = useMemo(() => folderPath(current, byId), [current, byId]);
  const parent = path.length ? path.at(-2)?.id ?? "" : null;
  const term = query.trim().toLocaleLowerCase();
  const searching = !!term;
  // A search looks through every folder; otherwise the library shows the open folder.
  const scope = useMemo(() => (live ?? []).filter((n) => { const f = folderOf(n, byId); return searching ? !isHidden(f, current, archived, byId) : f === current; }), [searching, live, byId, current, archived]);
  const sorted = useMemo(() => selectNotebooks(scope, query, sort, edited), [scope, query, sort, edited]);
  const folderList = useMemo(() => (folders ?? []).filter((f) => !isHidden(f.id, current, archived, byId) && (searching ? f.data.name.toLocaleLowerCase().includes(term) : folderOf(f, byId) === current)), [folders, searching, term, byId, current, archived]);
  const shownFolders = useMemo(() => (sort === "newest" || sort === "oldest"
    ? [...folderList].sort((a, b) => (sort === "newest" ? b.data.createdAt - a.data.createdAt : a.data.createdAt - b.data.createdAt) || a.id.localeCompare(b.id))
    : sortFolders(folderList)), [folderList, sort]);
  // Courses come first and get their own cards; the rest are plain folders.
  const shownCourses = useMemo(() => shownFolders.filter((f) => f.data.course?.code), [shownFolders]);
  const shownPlain = useMemo(() => shownFolders.filter((f) => !f.data.course?.code), [shownFolders]);
  const order = useMemo(() => (shelf || archive ? [] : [...shownCourses, ...shownPlain, ...sorted].map((i) => i.id)), [shelf, archive, shownCourses, shownPlain, sorted]);
  // Items can vanish under the selection (moved, deleted, synced away); only what is shown counts.
  const sel = order.filter((id) => selected.has(id));
  const selecting = selectMode || sel.length > 0;
  const barItems = sel.flatMap((id) => items.get(id) ?? []);
  // The bar comes in over the bottom of the page: the item that brought it stays clear of it, ⋯ and all.
  useEffect(() => {
    const id = selecting && anchor.current;
    if (id) mainRef.current?.querySelector(`[data-item-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [selecting]);
  const inside = (id: string) => childCounts.get(id) ?? 0;
  const where = (item: Item) => folderPath(folderOf(item, byId), byId).map((f) => f.data.name).join(" › ") || "Top level";
  const folderName = (id: string) => (id ? `“${byId.get(id)?.data.name ?? "folder"}”` : "the top level");
  const ipadNb = ipad && all?.find((n) => n.id === ipad.notebookId);
  const resolve = (ids: string[]) => ids.map((id) => items.get(id)).filter((i): i is Item => !!i);

  // ---------------------------------------------------------------------------------------------
  // Selection

  const select = (ids: string[], mode: MarqueeMode, base = selected) => {
    const next = mode === "replace" ? new Set<string>() : new Set(base);
    for (const id of ids) {
      if (mode === "toggle" && base.has(id)) next.delete(id);
      else next.add(id);
    }
    setSelected(next);
  };
  const marqueeBase = useRef<Set<string>>(new Set());
  const marquee = useMarquee(mainRef, {
    onStart: () => { marqueeBase.current = new Set(sel); setMenu(null); },
    onSelect: (ids, mode) => select(ids, mode, marqueeBase.current),
    onEmptyClick: (mode) => { if (mode === "replace" && !selectMode) clearSelection(); },
    onCancel: () => setSelected(new Set(marqueeBase.current)),
  });

  // ---------------------------------------------------------------------------------------------
  // Actions. Each takes ids, so a menu, the selection bar, a key or a drop can run it.

  const open = (item: Item, newTab = false) => {
    if (item.kind === "folder") return setFolder(item.id);
    markOpened(item.id);
    if (newTab) return void window.open(`/notebook?id=${item.id}`, "_blank", "noopener");
    navigate(`/notebook?id=${item.id}`);
  };

  // New notebook asks for its title, paper and page size first (NewNotebookDialog).
  const newBlank = () => setCreatingNotebook({ under: current });

  const createBlank = (title: string, paper: PaperChoice, pages: number, under = current) => {
    setCreatingNotebook(null);
    rememberPaper(paper);
    void mutate(async () => {
      const id = await createNotebook(title, Array.from({ length: pages }, () => blankPage({ paper })), undefined, undefined, undefined, under || undefined, undefined, paper);
      markOpened(id);
      navigate(`/notebook?id=${id}`);
    });
  };

  const newCourse = (name: string, code: string, under = current) => {
    setCreatingCourse(null);
    void mutate(async () => {
      const id = await createFolder(name, under || undefined);
      const row = (await db.entities.get(id)) as FolderEntity | undefined;
      if (row) await putEntities([{ ...row, data: { ...row.data, course: { code } } }]);
      try { sessionStorage.setItem(FOLDER_KEY, id); } catch {}
      navigate(`/sources?course=${encodeURIComponent(id)}`);
    });
  };

  /** Moves, then offers to put each item back where it was. */
  const runMoves = (moves: { item: Item; to: string }[], message: string) => {
    if (!moves.length) return;
    const back = moves.map(({ item }) => ({ id: item.id, to: folderOf(item, byId) }));
    void mutate(async () => {
      await moveItems(moves.map(({ item, to }) => ({ id: item.id, to })));
      showToast(message, () => moveItems(back));
    });
  };

  const moveTo = (ids: string[], to: string) => {
    setMoving(null);
    const all = resolve(ids);
    const ok = movable(all, to, byId);
    if (!ok.length) {
      if (all.some((i) => i.kind === "folder" && to && isWithin(to, i.id, byId))) setError("A folder can't go inside itself.");
      return;
    }
    runMoves(ok.map((item) => ({ item, to })), `Moved ${ok.length === 1 ? `“${itemName(ok[0])}”` : plural(ok.length, "item")} to ${folderName(to)}`);
  };

  const cutItems = (ids: string[]) => { setCut(ids); clearSelection(); };
  const paste = () => {
    if (!cut) return;
    setCut(null);
    moveTo(cut, current);
  };
  const cutLive = cut ? resolve(cut) : [];

  /** Up one level from wherever each item is (in a search they can be in different folders). */
  const moveUp = (ids: string[]) => {
    const all = resolve(ids);
    const moves = all.flatMap((item) => {
      const to = parentFolder(item, byId);
      return to === null || !movable([item], to, byId).length || !movable(all, to, byId).includes(item) ? [] : [{ item, to }];
    });
    const targets = new Set(moves.map((m) => m.to));
    runMoves(moves, `Moved ${moves.length === 1 ? `“${itemName(moves[0].item)}”` : plural(moves.length, "item")} up to ${targets.size === 1 ? folderName([...targets][0]) : "their parent folders"}`);
  };
  const canMoveUp = (ids: string[]) => resolve(ids).some((i) => parentFolder(i, byId) !== null);

  const group = (ids: string[], name: string) => {
    setNaming(null);
    const all = resolve(ids);
    void mutate(async () => {
      const id = await createFolder(name, current || undefined);
      const ok = movable(all, id, byId);
      const back = ok.map((item) => ({ id: item.id, to: folderOf(item, byId) }));
      await moveItems(ok.map((item) => ({ id: item.id, to: id })));
      setSelected(new Set([id]));
      anchor.current = id;
      showToast(`Made “${name}” with ${plural(ok.length, "item")}`, async () => {
        await moveItems(back);
        await setEntitiesDeleted([id], true);
      });
    });
  };

  const newFolder = (name: string, under = current) => {
    setNaming(null);
    void mutate(async () => {
      const id = await createFolder(name, under || undefined);
      if (under !== current) return setFolder(id);
      setSelected(new Set([id]));
      anchor.current = id;
    });
  };

  const rename = (item: Item, name: string) => {
    setRenaming(null);
    if (!name || name === itemName(item)) return;
    void mutate(async () => {
      const row = (await db.entities.get(item.id)) as Item | undefined;
      if (!row || row.deleted) return;
      await putEntities([row.kind === "folder" ? { ...row, data: { ...row.data, name } } : { ...row, data: { ...row.data, title: name } }]);
    });
  };

  /** Puts books read from PDFs (made before the shelf, or moved off it) on the Books shelf. */
  const shelve = (ids: string[]) => {
    const nbs = resolve(ids).filter((i): i is NotebookEntity => i.kind === "notebook" && !!i.data.reading);
    if (!nbs.length) return;
    const flip = (shelf: boolean) => Promise.all(nbs.map((n) => updateData<NotebookEntity["data"]>(n.id, (d) => (d.reading ? { ...d, reading: { ...d.reading, shelf } } : d)))).then(() => {});
    clearSelection();
    void mutate(async () => {
      await flip(true);
      showToast(nbs.length === 1 ? `Moved “${nbs[0].data.title}” to Books` : `Moved ${plural(nbs.length, "book")} to Books`, () => flip(false));
    });
  };

  /** Puts folders away with everything inside them, or brings them back. */
  const archiveFolders = (ids: string[], on: boolean) => {
    const fs = resolve(ids).filter((i) => i.kind === "folder");
    if (!fs.length) return;
    clearSelection();
    void mutate(async () => {
      const changed = await setArchived(ids, on);
      showToast(`${on ? "Archived" : "Unarchived"} ${fs.length === 1 ? `“${itemName(fs[0])}”` : plural(fs.length, "folder")}`, async () => { await setArchived(changed, !on); });
    });
  };

  const remove = (ids: string[]) => {
    setDeleting(null);
    const all = resolve(ids);
    const nbs = all.filter((i): i is NotebookEntity => i.kind === "notebook");
    const fs = all.filter((i): i is FolderEntity => i.kind === "folder");
    if (!all.length) return;
    setSelected((s) => new Set([...s].filter((id) => !ids.includes(id))));
    const message = all.length === 1 ? `Deleted “${itemName(all[0])}”` : `Deleted ${plural(all.length, "item")}`;
    void mutate(async () => {
      // Leave a folder that is going away for the nearest one that stays.
      if (current && fs.some((f) => isWithin(current, f.id, byId))) {
        const stay = folderPath(current, byId).reverse().find((f) => !fs.some((d) => isWithin(f.id, d.id, byId)));
        setFolder(stay?.id ?? "");
      }
      const undone = fs.length ? await deleteFolders(fs, nbs.map((n) => n.id)) : null;
      if (nbs.length) {
        setHidden((h) => new Set([...h, ...nbs.map((n) => n.id)]));
        await deletion.schedule(nbs);
      }
      showToast(message, async () => {
        const back = deletion.undo();
        if (back) setHidden((h) => new Set([...h].filter((id) => !back.some((n) => n.id === id))));
        if (undone) await restoreFolders(undone);
      });
    });
  };

  // ---------------------------------------------------------------------------------------------
  // Pointer and keyboard on cards

  const lastPointer = useRef<string>("mouse");
  const press = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null);
  const swallowClick = useRef(false);
  const cancelPress = () => { if (press.current) clearTimeout(press.current.timer); press.current = null; };

  const cardPointerDown = (item: Item) => (e: ReactPointerEvent) => {
    lastPointer.current = e.pointerType;
    // iOS doesn't always send a click after a long press, so a stale swallow ends at the next press.
    swallowClick.current = false;
    if (e.pointerType === "mouse") return;
    // Touch and pencil: a long press selects, the way Photos and Files do.
    cancelPress();
    const timer = setTimeout(() => {
      press.current = null;
      swallowClick.current = true;
      setSelectMode(true);
      setSelected((s) => new Set(s).add(item.id));
      anchor.current = item.id;
      navigator.vibrate?.(10);
    }, LONG_PRESS_MS);
    press.current = { timer, x: e.clientX, y: e.clientY };
  };
  const cardPointerMove = (e: ReactPointerEvent) => {
    if (press.current && Math.hypot(e.clientX - press.current.x, e.clientY - press.current.y) > 8) cancelPress();
  };

  /**
   * A click opens. Once something is selected it adds or removes instead, with a mouse, a finger or the
   * Pencil alike. Shift picks a range, Cmd/Ctrl toggles one.
   */
  const cardClick = (item: Item) => (e: ReactMouseEvent) => {
    if (swallowClick.current) { swallowClick.current = false; e.preventDefault(); return; }
    if (e.button !== 0) return;
    const range = e.shiftKey, toggle = e.metaKey || e.ctrlKey;
    if (!range && !toggle && !selecting) {
      // The second half of a double-click on a folder lands on whatever that folder shows there.
      if (e.detail > 1) return e.preventDefault();
      if (item.kind === "folder") return open(item);
      markOpened(item.id); // the link opens it
      return;
    }
    e.preventDefault();
    if (range) select(rangeIds(order, anchor.current, item.id), toggle ? "add" : "replace");
    else toggleOne(item);
  };
  /** While selecting, a double-click still opens: its two clicks leave the selection as it was. */
  const cardDoubleClick = (item: Item) => (e: ReactMouseEvent) => {
    if (selecting && lastPointer.current === "mouse" && !e.shiftKey && !e.metaKey && !e.ctrlKey) open(item);
  };
  const toggleOne = (item: Item) => {
    select([item.id], "toggle");
    anchor.current = item.id;
  };

  const openMenu = (ids: string[], x: number, y: number, from?: HTMLElement) => setMenu({ x, y, ids, from });
  const cardContextMenu = (item: Item) => (e: ReactMouseEvent) => {
    e.preventDefault();
    cancelPress();
    // The keyboard menu key (or Shift+F10) has no pointer position: open by the card.
    if (!e.clientX && !e.clientY) {
      const r = e.currentTarget.getBoundingClientRect();
      e = { ...e, clientX: r.left + 24, clientY: r.top + 24 };
    }
    // On an unselected item it acts on that one alone, like its ⋯, and leaves the selection as it is.
    openMenu(selected.has(item.id) ? sel : [item.id], e.clientX, e.clientY);
  };

  /** Space toggles the focused card; arrows move focus between cards, Shift+arrows extend the selection. */
  const cardKeyDown = (item: Item) => (e: ReactKeyboardEvent) => {
    if (!(e.target instanceof HTMLElement) || !e.target.matches("[data-opener]")) return;
    if (e.key === " ") {
      e.preventDefault();
      toggleOne(item);
      return;
    }
    if (!e.key.startsWith("Arrow") || e.metaKey || e.ctrlKey || e.altKey) return;
    const cards = Array.from(mainRef.current?.querySelectorAll<HTMLElement>("[data-item-id]") ?? []);
    const here = cards.findIndex((c) => c.dataset.itemId === item.id);
    let next: HTMLElement | undefined;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") next = cards[here + (e.key === "ArrowRight" ? 1 : -1)];
    else {
      // Up and down go to the nearest card in the row above or below.
      const r = cards[here].getBoundingClientRect();
      const down = e.key === "ArrowDown";
      const cx = r.left + r.width / 2;
      next = cards
        .filter((c) => { const b = c.getBoundingClientRect(); return down ? b.top >= r.bottom - 1 : b.bottom <= r.top + 1; })
        .sort((a, b) => {
          const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
          const dy = down ? ra.top - rb.top : rb.bottom - ra.bottom;
          return dy || Math.abs(ra.left + ra.width / 2 - cx) - Math.abs(rb.left + rb.width / 2 - cx);
        })[0];
    }
    if (!next) return;
    e.preventDefault();
    const id = next.dataset.itemId!;
    next.querySelector<HTMLElement>("[data-opener]")?.focus();
    next.scrollIntoView({ block: "nearest" });
    if (e.shiftKey) {
      if (!anchor.current || !sel.length) anchor.current = item.id;
      select(rangeIds(order, anchor.current, id), "replace");
    } else if (sel.length) {
      select([id], "replace");
      anchor.current = id;
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (typing(e.target) || document.querySelector('[role="dialog"]') || menu || newMenu) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "a" && order.length) {
        e.preventDefault();
        setSelected(new Set(order));
      } else if (mod && e.key.toLowerCase() === "z" && !e.shiftKey && toast?.undo) {
        e.preventDefault();
        const undo = toast.undo;
        setToast(null);
        void mutate(undo);
      } else if (mod && e.key.toLowerCase() === "x" && sel.length) {
        e.preventDefault();
        cutItems(sel);
      } else if (mod && e.key.toLowerCase() === "v" && cutLive.length) {
        e.preventDefault();
        paste();
      } else if (e.key === "Escape" && navOpen) {
        setNavOpen(false);
      } else if (e.key === "Escape" && selecting) {
        clearSelection();
      } else if (e.key === "Escape" && cut) {
        setCut(null);
      } else if ((e.key === "Delete" || e.key === "Backspace") && sel.length) {
        e.preventDefault();
        setDeleting(sel);
      } else if (e.key === "F2" && sel.length === 1) {
        e.preventDefault();
        setRenaming(items.get(sel[0]) ?? null);
      } else if (e.key === "Enter" && sel.length === 1 && !(e.target instanceof HTMLAnchorElement || e.target instanceof HTMLButtonElement)) {
        const item = items.get(sel[0]);
        if (item) open(item, mod);
      } else if (mod && e.key === "ArrowUp" && parent !== null) {
        // Always the enclosing folder, as in Finder. With a selection it used to move the files there instead.
        e.preventDefault();
        setFolder(parent);
      } else if (mod && e.key === "ArrowDown" && sel.length === 1) {
        e.preventDefault();
        const item = items.get(sel[0]);
        if (item) open(item);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // ---------------------------------------------------------------------------------------------
  // Drag and drop: cards onto folders, crumbs or "Back"; PDFs from outside onto a folder or the page.

  const dragProps = (item: Item) => ({
    draggable: true,
    onDragStart: (e: DragEvent) => {
      // Touch and pencil drags fight with scrolling and long-press selection; those move through the menu.
      if (lastPointer.current !== "mouse") { e.preventDefault(); return; }
      cancelPress();
      const ids = selected.has(item.id) ? sel : [item.id];
      dragging.current = ids;
      e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(ids));
      e.dataTransfer.effectAllowed = "move";
      if (ids.length > 1) {
        const ghost = document.createElement("div");
        ghost.textContent = `${ids.length} items`;
        ghost.style.cssText = "position:fixed;top:-100px;left:0;padding:6px 12px;border-radius:999px;background:#4a6cf7;color:#fff;font:600 13px system-ui";
        document.body.appendChild(ghost);
        e.dataTransfer.setDragImage(ghost, 16, 16);
        setTimeout(() => ghost.remove());
      }
    },
    onDragEnd: () => { dragging.current = []; setDropTarget(null); },
  });
  const accepts = (to: string) => {
    const all = resolve(dragging.current);
    return all.length > 0 && movable(all, to, byId).length > 0;
  };
  // One set of handlers for every drop target; each names its folder in data-drop.
  const dropTo = (e: DragEvent) => (e.currentTarget as HTMLElement).dataset.drop ?? "";
  const onDropOver = (e: DragEvent) => {
    const files = dragHasFiles(e), to = dropTo(e);
    if (!files && to === BOOKS) return;
    if (!files && !(e.dataTransfer.types.includes(DRAG_TYPE) && accepts(to))) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = files ? "copy" : "move";
    setDropTarget(to);
  };
  const onDropLeave = (e: DragEvent) => { const to = dropTo(e); setDropTarget((t) => (t === to ? null : t)); };
  const onDropHere = (e: DragEvent) => {
      const to = dropTo(e);
      setDropTarget(null);
      if (dragHasFiles(e)) {
        e.preventDefault();
        e.stopPropagation();
        if (to === BOOKS) pdf.current?.importFiles(Array.from(e.dataTransfer.files), "", true);
        else pdf.current?.importFiles(Array.from(e.dataTransfer.files), to);
        return;
      }
      const raw = e.dataTransfer.getData(DRAG_TYPE);
      if (!raw) return;
      e.preventDefault();
      e.stopPropagation();
      try { moveTo(JSON.parse(raw) as string[], to); } catch {}
  };
  const dropHandlers = { onDragOver: onDropOver, onDragLeave: onDropLeave, onDrop: onDropHere };
  const isDrop = (to: string) => dropTarget === to;

  // ---------------------------------------------------------------------------------------------
  // Render

  /** What the menu offers for `ids` (empty: the page itself). Plain data; runMenu does the work. */
  const menuItems = (ids: string[]): MenuEntry[] => {
    const all = resolve(ids);
    if (!all.length) return [
      { id: "new-notebook", icon: "notebook", label: "New notebook" },
      { id: "new-course", icon: "school", label: "New course" },
      { id: "new-folder", icon: "folderPlus", label: "New folder" },
      ...(cutLive.length ? [{ id: "paste" as const, icon: "copy" as const, label: `Paste ${plural(cutLive.length, "item")} here`, hint: "⌘V" }] : []),
      ...(order.length ? [{ id: "select-all" as const, icon: "check" as const, label: "Select all", hint: "⌘A" }] : []),
    ];
    const one = all.length === 1 ? all[0] : null;
    const up = all.map((i) => parentFolder(i, byId)).filter((p): p is string => p !== null);
    const upLabel = up.length && new Set(up).size === 1 ? `Move up to ${up[0] ? `“${byId.get(up[0])?.data.name}”` : "the top level"}` : "Move up a level";
    const entries: (MenuEntry | false)[] = [
      !!one && { id: "open", icon: one.kind === "folder" ? "folder" : "notebook", label: "Open", hint: "↵" },
      one?.kind === "notebook" && { id: "open-tab", icon: "globe", label: "Open in new tab" },
      one?.kind === "folder" && { id: "sources", icon: "school", label: one.data.course?.code ? "Open sources" : "Make it a course…" },
      all.every((i) => i.kind === "notebook" && i.data.reading) && { id: "shelve", icon: "book", label: "Move to Books" },
      !!one && { id: "rename", icon: "edit", label: "Rename", hint: "F2" },
      all.some((i) => i.kind === "notebook") && { id: "export-pdf", icon: "fileDown", label: "Export as PDF" },
      { id: "move", icon: "folderMove", label: "Move to…" },
      { id: "cut", icon: "copy", label: "Cut to move elsewhere", hint: "⌘X" },
      !!up.length && { id: "move-up", icon: "arrowUp", label: upLabel },
      all.every((i) => i.kind === "folder") && (all.every((i) => i.kind === "folder" && i.data.archivedAt)
        ? { id: "unarchive", icon: "archive", label: one ? "Unarchive" : `Unarchive ${plural(all.length, "folder")}` }
        : all.every((i) => !archived.has(i.id)) && { id: "archive", icon: "archive", label: one ? "Archive" : `Archive ${plural(all.length, "folder")}` }),
      { id: "group", icon: "folderPlus", label: one ? "New folder with this" : `New folder with ${plural(all.length, "item")}` },
      all.every((i) => selected.has(i.id))
        ? { id: "deselect", icon: "x", label: all.length === 1 ? "Deselect" : "Clear selection" }
        : { id: "select", icon: "check", label: "Select" },
      { id: "delete", icon: "trash", label: one ? "Delete" : `Delete ${plural(all.length, "item")}`, hint: "⌫", danger: true },
    ];
    return entries.filter((e): e is MenuEntry => !!e);
  };
  const [exporting, setExporting] = useState<string | null>(null);
  // Stops a long export between pages (performance plan 2.4).
  const exportAbort = useRef<AbortController | null>(null);
  /** The notebooks among `ids`, in library order, rendered into one PDF. */
  const [checkedExport, setCheckedExport] = useState<{ report: ConversionReport; nbs: string[] } | null>(null);
  // Checked first (FT-016): when the PDF would lose something, the preview shows where before anything renders.
  const exportPdf = (ids: string[]) => {
    const nbs = (shelf ? ids : order.filter((id) => ids.includes(id))).filter((id) => items.get(id)?.kind === "notebook");
    if (exporting || !nbs.length) return;
    setExporting("Checking…");
    import("./PrintNotebook").then(({ exportCheck }) => exportCheck(exportName(nbs), nbs)).then(
      (report) => {
        if (report.issues.length) { setExporting(null); setCheckedExport({ report, nbs }); }
        else renderPdf(nbs);
      },
      (e) => { setExporting(null); setToast({ key: Date.now(), message: `Export failed: ${(e as Error).message}` }); },
    );
  };
  const exportName = (nbs: string[]) => `${nbs.length === 1 ? (items.get(nbs[0]) as NotebookEntity).data.title.replace(/[\\/:*?"<>|]/g, "_") || "notebook" : `${nbs.length} notebooks`}.pdf`;
  const renderPdf = (nbs: string[]) => {
    setCheckedExport(null);
    setExporting("Preparing…");
    const ctl = (exportAbort.current = new AbortController());
    import("./PrintNotebook")
      .then(({ notebooksPdf }) => notebooksPdf(nbs, (done, total) => setExporting(`Exporting ${Math.min(total, Math.floor(done) + 1)} / ${total}…`), ctl.signal))
      .then(
        (pdf) => downloadFile(exportName(nbs), pdf, "application/pdf"),
        (e) => setToast({ key: Date.now(), message: ctl.signal.aborted ? "Export cancelled" : `Export failed: ${(e as Error).message}` }),
      )
      .finally(() => { exportAbort.current = null; setExporting(null); });
  };
  const runMenu = (action: MenuAction, ids: string[]) => {
    const one = ids.length === 1 ? items.get(ids[0]) : undefined;
    switch (action) {
      case "new-notebook": return void newBlank();
      case "new-course": return setCreatingCourse({});
      case "new-folder": return setNaming({});
      case "select-all": return setSelected(new Set(order));
      case "open": return one && open(one);
      case "open-tab": return one && open(one, true);
      case "sources": return one && navigate(sourcesHref(one.id));
      case "rename": return setRenaming(one ?? null);
      case "move": return setMoving(ids);
      case "cut": return cutItems(ids);
      case "paste": return paste();
      case "move-up": return moveUp(ids);
      case "group": return setNaming({ group: ids });
      case "deselect": return setSelected((s) => new Set([...s].filter((id) => !ids.includes(id))));
      case "select": setSelectMode(true); select(ids, "add"); anchor.current = ids[0]; return;
      case "delete": return setDeleting(ids);
      case "export-pdf": return exportPdf(ids);
      case "shelve": return shelve(ids);
      case "archive": return archiveFolders(ids, true);
      case "unarchive": return archiveFolders(ids, false);
    }
  };

  const card = (item: Item) => {
    const isSel = selected.has(item.id) && sel.includes(item.id);
    const name = itemName(item);
    const isFolder = item.kind === "folder";
    // Lit while its menu is open, so it's clear what the menu acts on.
    const menuHere = !!menu?.ids.includes(item.id);
    const n = isFolder ? inside(item.id) : counts?.get(item.id);
    const meta = isFolder
      ? plural(n ?? 0, "item")
      : <>{counts === undefined ? "…" : plural(n ?? 0, "page")} · <span title={`Created ${new Date(item.data.createdAt).toLocaleDateString()}`}>{edited === undefined ? "…" : formatEdited(edited.get(item.id) ?? item.data.createdAt, now)}</span></>;
    const at = searching ? where(item) : "";
    const check = (
      <button type="button" role="checkbox" aria-checked={isSel} aria-label={`Select ${name}`}
        onClick={(e) => { if (e.shiftKey) select(rangeIds(order, anchor.current, item.id), "add"); else toggleOne(item); }}
        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-xs transition-opacity ${isSel ? "border-brand-600 bg-brand-600 text-on-accent" : "border-slate-300 bg-white text-transparent hover:border-brand-500"} ${selecting || isSel ? "opacity-100" : "pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 focus-visible:opacity-100"}`}>
        <Icon name="tick" />
      </button>
    );
    const more = (
      <button type="button" aria-label={`More actions for ${name}`} aria-haspopup="menu" aria-expanded={!!menu?.from && menuHere} title="More actions"
        onClick={(e) => {
          if (menu?.from === e.currentTarget) return setMenu(null);
          const r = e.currentTarget.getBoundingClientRect();
          openMenu(selected.has(item.id) ? sel : [item.id], r.right, r.bottom + 4, e.currentTarget);
        }}
        className="item-actions icon-btn h-8 w-8 shrink-0 pointer-coarse:h-11 pointer-coarse:w-11"><Icon name="more" /></button>
    );
    const common = {
      "data-item-id": item.id,
      "data-selected": isSel || undefined,
      onContextMenu: cardContextMenu(item),
      onKeyDown: cardKeyDown(item),
      onPointerDown: cardPointerDown(item),
      onPointerMove: cardPointerMove,
      onPointerUp: cancelPress,
      onPointerCancel: cancelPress,
      ...dragProps(item),
      ...(isFolder ? { "data-drop": item.id, ...dropHandlers } : {}),
    };
    const dim = cut?.includes(item.id) ? "opacity-50" : "";
    const ring = dim + " " + (isSel ? "!border-brand-500 ring-2 ring-brand-500/40" : menuHere ? "!border-brand-400 shadow-lift" : isFolder && isDrop(item.id) ? "!border-brand-400 bg-brand-50" : "");
    // A notebook opens through its link (so it can open in a new tab); a folder through a button.
    const opener = (className: string, children: ReactNode) => isFolder
      ? <button type="button" data-opener onClick={cardClick(item)} onDoubleClick={cardDoubleClick(item)} className={className}>{children}</button>
      : <Link to={`/notebook?id=${item.id}`} data-opener onClick={cardClick(item)} onDoubleClick={cardDoubleClick(item)} draggable={false} className={className}>{children}</Link>;

    // A course folder (its sources live on the Mac, src/lib/sources.ts) says so with its code.
    const course = isFolder ? item.data.course?.code : undefined;
    const working = isFolder ? courseJobs.filter((j) => j.courseId === item.id) : [];
    const activity = !!working.length && (
      <span className="flex min-w-0 items-center gap-1 text-brand-700" title={working.map((j) => jobLabels(j).running).join(", ")}>
        <Icon name="refresh" className="shrink-0 animate-spin motion-reduce:animate-none" />
        <span className="truncate">{jobLabels(working[0]).running}{working.length > 1 ? ` +${working.length - 1}` : ""}…</span>
        {working[0].fraction && <span className="shrink-0 tabular-nums text-brand-600" data-run-fraction>{working[0].fraction.done}/{working[0].fraction.total}{working[0].fraction.stage === "weeks" ? " weeks" : ""}</span>}
      </span>
    );
    if (view === "list") return (
      <li key={item.id} {...common} className={`group flex items-center gap-3 border-b border-slate-100 py-1.5 pl-3 pr-2 last:border-b-0 scroll-mb-28 scroll-mt-20 [-webkit-touch-callout:none] ${dim} ${isSel || (isFolder && isDrop(item.id)) ? "bg-brand-50" : menuHere ? "bg-slate-100" : "hover:bg-slate-50"}`}>
        {check}
        {opener("flex min-w-0 flex-1 items-center gap-3 rounded-lg py-1.5 text-left", <>
          <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-base ${course ? "bg-brand-50 text-brand-700" : isFolder ? "bg-brand-50 text-brand-600" : "bg-slate-100 text-slate-500"}`}><Icon name={course ? "school" : isFolder ? "folder" : item.data.reading ? "book" : "notebook"} /></span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-slate-900" title={name}>{name}</span>
            {at && <span className="block truncate text-xs text-slate-500">In {at}</span>}
          </span>
          <span className="hidden shrink-0 text-xs text-slate-500 sm:block">{activity || meta}</span>
        </>)}
        {course && <Link to={sourcesHref(item.id)} draggable={false} className="btn btn-ghost btn-sm shrink-0">Sources</Link>}
        {more}
      </li>
    );

    if (isFolder && course) return (
      <li key={item.id} {...common} className={`group card relative flex flex-col transition-shadow hover:shadow-lift scroll-mb-28 scroll-mt-20 [-webkit-touch-callout:none] ${ring}`}>
        {opener("flex w-full flex-1 items-center gap-3 rounded-t-2xl p-4 pr-12 text-left", <>
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-brand-50 text-lg text-brand-700"><Icon name="school" /></span>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium text-slate-900" title={name}>{name}</span>
            <span className="flex min-w-0 items-center gap-1.5 text-xs text-slate-500">
              <span className="max-w-28 shrink-0 truncate rounded-md bg-slate-100 px-1.5 font-medium text-slate-600" title={course}>{course}</span>
              <span className="truncate">{at ? `In ${at} · ` : ""}{meta}</span>
            </span>
          </span>
        </>)}
        {/* The course's files and study pages are one tap from its card, not only from inside it. */}
        <Link to={sourcesHref(item.id)} draggable={false}
          className="flex min-h-11 items-center gap-2 rounded-b-2xl border-t border-slate-100 px-4 py-2 text-sm text-slate-600 transition-colors hover:bg-slate-50 hover:text-brand-700">
          {activity || <><Icon name="file" className="shrink-0 text-slate-400" /><span className="truncate">Course files and jobs</span></>}
          <Icon name="chevronRight" className="ml-auto shrink-0 text-slate-400" />
        </Link>
        <div className="absolute left-[26px] top-[38px] -translate-y-1/2">{check}</div>
        <div className="absolute right-2 top-[38px] -translate-y-1/2">{more}</div>
      </li>
    );

    if (isFolder) return (
      <li key={item.id} {...common} className={`group card relative transition-shadow hover:shadow-lift scroll-mb-28 scroll-mt-20 [-webkit-touch-callout:none] ${ring}`}>
        {opener("flex w-full items-center gap-3 rounded-2xl p-3 pr-12 text-left", <>
          <span className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-lg ${course ? "bg-brand-50 text-brand-700" : "bg-brand-50 text-brand-600"}`}><Icon name={course ? "school" : "folder"} /></span>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium text-slate-900" title={name}>{name}</span>
            <span className="flex min-w-0 items-center gap-1.5 text-xs text-slate-500">
              {course && <span className="max-w-28 shrink-0 truncate rounded-md bg-slate-100 px-1.5 font-medium text-slate-600" title={course}>{course}</span>}
              {activity || <span className="truncate">{at ? `In ${at} · ` : ""}{meta}</span>}
            </span>
          </span>
        </>)}
        {/* Over the folder's icon, so the name keeps its room. */}
        <div className="absolute left-[22px] top-1/2 -translate-y-1/2">{check}</div>
        <div className="absolute right-2 top-1/2 -translate-y-1/2">{more}</div>
      </li>
    );

    return (
      <li key={item.id} {...common} className={`group card relative overflow-hidden transition-shadow hover:shadow-lift scroll-mb-28 scroll-mt-20 [-webkit-touch-callout:none] ${ring}`}>
        {opener("block rounded-2xl", <>
          <div className="page-tray">
            <div className="page-sample">
              <NotebookThumb notebookId={item.id} stamp={edited === undefined ? undefined : edited.get(item.id) ?? item.data.createdAt} />
            </div>
            {isSel && <div className="absolute inset-0 bg-brand-500/10" />}
            {item.data.reading && (
              <span className="absolute right-2.5 top-2.5 flex items-center gap-1 rounded-full bg-black/60 px-2 py-0.5 text-xs font-medium text-on-accent backdrop-blur"><Icon name="book" />Book</span>
            )}
          </div>
          <div className="py-3 pl-4 pr-12">
            <div className="truncate text-[0.9375rem] font-semibold tracking-tight text-slate-900" title={name}>{name}</div>
            {at && <div className="mt-0.5 flex min-w-0 items-center gap-1 text-xs text-slate-500"><Icon name="folder" className="shrink-0" /><span className="truncate">{at}</span></div>}
            <div className="mt-0.5 text-xs text-slate-500">{meta}</div>
          </div>
        </>)}
        <div className="absolute left-2.5 top-2.5">{check}</div>
        <div className="absolute bottom-2 right-1.5">{more}</div>
      </li>
    );
  };

  const loading = live === undefined || folders === undefined;
  const nothingAtAll = !loading && live.length === 0 && folders.length === 0;
  const crumbs = [{ id: "", name: "Library" }, ...path.slice(0, -1).map((f) => ({ id: f.id, name: f.data.name }))];
  const here = path.at(-1);
  // The course the open folder is, or sits inside: its sources lead the page.
  const course = path.findLast((f) => f.data.course?.code);
  // Inside the archive: the folder that put this one there.
  const putAway = path.find((f) => f.data.archivedAt);
  const recent = !loading && live.length > 0 && (folders.length > 0 || live.length > 3 || opened.size > 0)
    ? continueNotebooks(live.filter((n) => !archived.has(folderOf(n, byId))), edited, opened, 4)
    : [];
  // Two notebooks with one name in the narrow Continue strip: each also says which course it's in.
  const twins = twinPlaces(recent, byId);
  const follow = ipadNb || undefined;
  // Resume on the notebook the sidebar already shows goes on its row, not again in the strip (H-095).
  const session = useResumeSession();
  const sidebarResume = wide && follow && session?.notebookId === follow.id ? session.resume : undefined;
  const newMenuEntries: MenuEntry[] = [
    { id: "new-notebook", icon: "notebook", label: "Notebook" },
    { id: "new-course", icon: "school", label: "Course" },
    { id: "new-folder", icon: "folderPlus", label: "Folder" },
  ];
  const grid = (label: string, list: Item[], first: boolean, cols: string) => !!list.length && <>
    <GroupHeading label={label} first={first} />
    <ul aria-label={label} className={`grid grid-cols-1 gap-4 sm:grid-cols-2 ${cols}`}>{list.map(card)}</ul>
  </>;

  return (
    <>
      <div className="md:flex">
        {navOpen && <div aria-hidden className="fixed inset-0 z-40 bg-black/30 md:hidden" onClick={() => setNavOpen(false)} />}
        <aside id="library-nav" data-no-marquee
          className={`fixed inset-y-0 left-0 z-50 w-72 max-w-[85vw] bg-white transition-[transform,visibility] motion-reduce:transition-none md:sticky md:top-0 md:z-auto md:h-screen md:w-60 md:shrink-0 md:translate-x-0 lg:w-64 ${navOpen ? "translate-x-0 shadow-lift" : "-translate-x-full max-md:invisible"}`}>
          <LibrarySidebar
            folders={folders ?? []}
            path={path}
            recent={wide ? recent.filter((nb) => nb.id !== follow?.id) : []}
            shelf={shelf}
            archive={archive}
            busyCourses={new Set(courseJobs.map((j) => j.courseId))}
            ipad={wide ? follow : undefined}
            resume={sidebarResume}
            sync={wide}
            dropHandlers={dropHandlers}
            dropTarget={dropTarget}
            onOpen={setFolder}
            onOpenNotebook={markOpened}
            onNewCourse={() => { setNavOpen(false); setCreatingCourse({ under: "" }); }}
            onNewFolder={() => { setNavOpen(false); setNaming({ under: "" }); }}
          />
        </aside>

      <main
        ref={mainRef}
        onPointerDown={marquee.onPointerDown}
        onContextMenu={(e) => { if (!shelf && !archive && e.target instanceof Element && !e.target.closest("a, button, input, select, textarea, [data-item-id], [data-no-marquee]")) { e.preventDefault(); openMenu([], e.clientX, e.clientY); } }}
        onDragOver={(e) => { if (dragHasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } }}
        onDrop={(e) => { if (dragHasFiles(e)) { e.preventDefault(); pdf.current?.importFiles(Array.from(e.dataTransfer.files), shelf ? "" : current, shelf); } }}
        className={`min-h-screen min-w-0 flex-1 px-4 pt-4 sm:px-8 sm:pt-8 ${selecting ? "pb-32" : "pb-16"}`}
      >
       <div className="mx-auto max-w-6xl">
        {/* Narrow: the sidebar is a drawer, opened from here. */}
        <div className="mb-6 flex items-center gap-2.5 md:hidden">
          <button type="button" onClick={() => setNavOpen(true)} aria-label="Courses and folders" aria-expanded={navOpen} aria-controls="library-nav" className="icon-btn h-10 w-10 text-lg pointer-coarse:h-11 pointer-coarse:w-11"><Icon name="sidebar" /></button>
          <Logo />
          <span className="text-lg font-semibold tracking-tight text-slate-900">padSync</span>
          {!wide && <SyncBadge align="start" />}
        </div>

        {!shelf && !archive && <>
        <header className="mb-5 flex flex-wrap items-center justify-between gap-x-4 gap-y-3" aria-labelledby="library-title">
          <div className="min-w-0">
            {!!path.length && (
              <nav aria-label="Folders" className="mb-1 flex flex-wrap items-center gap-1 text-sm text-slate-500">
                {crumbs.map((c) => (
                  <span key={c.id} className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setFolder(c.id)}
                      data-drop={c.id}
                      {...dropHandlers}
                      title="Open folder, or drop items here to move them"
                      className={`-ml-1.5 rounded-md px-1.5 py-0.5 hover:text-brand-700 hover:underline pointer-coarse:min-h-11 pointer-coarse:px-2 ${isDrop(c.id) ? "bg-brand-100 text-brand-800 ring-2 ring-brand-400" : ""}`}
                    >
                      {c.name}
                    </button>
                    <Icon name="chevronRight" className="text-slate-400" />
                  </span>
                ))}
              </nav>
            )}
            <h1 id="library-title" className="workspace-title flex flex-wrap items-center gap-x-3 gap-y-1 break-words text-slate-900">
              {here?.data.name ?? "Library"}
              {here?.data.course?.code && !here.data.name.includes(here.data.course.code) && <span className="rounded-lg bg-brand-50 px-2 py-0.5 text-sm font-semibold tracking-normal text-brand-700">{here.data.course.code}</span>}
            </h1>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {here && !course && (
              <Link to={sourcesHref(here.id)} className="btn btn-ghost pointer-coarse:min-h-11" title="Link this folder to a course folder on the Mac"><Icon name="school" />Make it a course</Link>
            )}
            {!nothingAtAll && !loading && (
              <button type="button" onClick={() => pdf.current?.open()} className="btn btn-secondary pointer-coarse:min-h-11">
                <Icon name="import" />Import
              </button>
            )}
            {/* On a phone: a whiteboard photo or voice note to a notebook page (FT-033). */}
            {!nothingAtAll && !loading && (
              <button type="button" onClick={() => setCapturing(true)} className="btn btn-secondary pointer-coarse:min-h-11 sm:hidden" data-open-capture>
                <Icon name="image" />Capture
              </button>
            )}
            {capturing && <Suspense fallback={null}><PhoneCapture onClose={() => setCapturing(false)} /></Suspense>}
            <button
              type="button"
              disabled={busy}
              aria-haspopup="menu"
              aria-expanded={!!newMenu}
              onClick={(e) => {
                if (newMenu) return setNewMenu(null);
                const r = e.currentTarget.getBoundingClientRect();
                setNewMenu({ x: r.right - 208, y: r.bottom + 6, from: e.currentTarget });
              }}
              className="btn btn-primary pointer-coarse:min-h-11"
            >
              <Icon name="plus" />{busy ? "Saving…" : "New"}<Icon name="chevronDown" className="-mr-0.5 text-sm opacity-80" />
            </button>
          </div>
        </header>

        {error && <p role="alert" className="mb-4 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">{error}</p>}
        {putAway && (
          <div className="mb-4 flex items-center gap-2 rounded-lg bg-slate-100 px-3 py-2 text-sm text-slate-600">
            <Icon name="archive" className="shrink-0" />
            <span className="min-w-0 flex-1 truncate">“{putAway.data.name}” is archived</span>
            <button type="button" disabled={busy} onClick={() => archiveFolders([putAway.id], false)} className="btn btn-secondary btn-sm shrink-0">Unarchive</button>
          </div>
        )}
        {course && <CourseBanner course={course} inside={course !== here} />}
        {/* Wide, the sidebar has this; narrow, it's a drawer, so it shows here. */}
        {!wide && follow && (
          <Link to={`/notebook?id=${follow.id}`} onClick={() => markOpened(follow.id)} className="mb-6 flex items-center gap-3 rounded-2xl border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-800 transition-colors hover:bg-brand-100">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-brand-600 text-on-accent"><Icon name="tablet" /></span>
            <span className="min-w-0 break-words">Currently on <strong>{follow.data.title}</strong>. Open and follow →</span>
          </Link>
        )}

        </>}

        {/* One compact home strip (P-15): where another device left off. */}
        {!current && !shelf && !archive && (
          <div data-home-strip className="mb-4 empty:hidden">
            <ResumeBanner hideNotebook={sidebarResume ? follow?.id : undefined} />
          </div>
        )}
        {current && !course && <ResumeBanner />}
        <div data-no-marquee><PdfImport ref={pdf} folderId={current} inline={!shelf && !archive && nothingAtAll} books={shelf} /></div>

        {shelf ? (
          <Bookshelf books={books ?? []} counts={counts} edited={edited} opened={opened} now={now}
            onOpen={(b, newTab) => open(b, newTab)} onImport={() => pdf.current?.open()}
            onAddClassic={(c) => void pdf.current?.importFiles([{ name: `${c.title}.epub`, load: () => classicFile(c) }], "", true)}
            onRename={setRenaming} onDelete={setDeleting} onExport={exportPdf} />
        ) : archive ? <>
          {error && <p role="alert" className="mb-4 rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800">{error}</p>}
          <ArchiveList folders={(folders ?? []).filter((f) => archived.has(f.id) && !archived.has(folderOf(f, byId)))} all={byId} inside={inside} busy={busy}
            onOpen={setFolder} onUnarchive={(id) => archiveFolders([id], false)} />
        </> : <>
        {!wide && !searching && !current && !!recent.length && (
          <section aria-labelledby="continue-heading" className="mb-3" data-no-marquee>
            <h2 id="continue-heading" className="section-label mb-2">Continue</h2>
            <ul aria-label="Continue" className="flex gap-2 overflow-x-auto pb-2">
              {recent.map((nb) => (
                <li key={nb.id} className="shrink-0">
                  <Link to={`/notebook?id=${nb.id}`} onClick={() => markOpened(nb.id)} className="btn btn-secondary min-h-11">
                    <Icon name="clock" /><span className="max-w-44 truncate">{nb.data.title}</span>
                    {twins.has(nb.id) && <span className="max-w-32 truncate font-normal text-slate-500">{twins.get(nb.id)}</span>}
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Search, sort and view stay in reach while the grid scrolls. */}
        {!nothingAtAll && !loading && (
          <div className="library-tools touch-tools sticky top-0 z-20 -mx-4 mb-2 flex flex-wrap items-center gap-2 border-b border-slate-200/80 px-4 py-3 sm:-mx-8 sm:px-8">
            <label className="relative min-w-0 flex-1 basis-48 sm:max-w-sm">
              <span className="sr-only">Search notebooks</span>
              <Icon name="search" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input ref={searchInput} type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={path.length ? "Search all notebooks…" : "Search by title…"} className="field pl-9" />
            </label>
            <span className="ml-auto flex flex-wrap items-center gap-2">
              <label>
                <span className="sr-only">Sort by</span>
                <select value={sort} onChange={(e) => setSort(e.target.value as LibrarySort)} className="field w-auto pr-8">
                  <option value="recent">Recently edited</option><option value="newest">Newest first</option><option value="oldest">Oldest first</option><option value="title">Title A–Z</option>
                </select>
              </label>
              <div role="group" aria-label="View" className="segmented">
                <button type="button" aria-pressed={view === "grid"} onClick={() => setView("grid")} className="!px-2 !py-1.5 pointer-coarse:!px-2.5 pointer-coarse:!py-2" title="Grid"><Icon name="grid" /><span className="sr-only">Grid view</span></button>
                <button type="button" aria-pressed={view === "list"} onClick={() => setView("list")} className="!px-2 !py-1.5 pointer-coarse:!px-2.5 pointer-coarse:!py-2" title="List"><Icon name="list" /><span className="sr-only">List view</span></button>
              </div>
              <button type="button" aria-pressed={selectMode} onClick={() => (selectMode ? clearSelection() : setSelectMode(true))} className="btn btn-ghost">{selectMode ? "Done" : "Select"}</button>
            </span>
          </div>
        )}

        {loading ? <SkeletonRows label="Loading notebooks" /> : nothingAtAll ? (
          <div className="mt-8 rounded-2xl border border-slate-200 bg-white px-6 py-14 text-center shadow-card">
            <span className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-50 text-2xl text-brand-600"><Icon name="notebook" /></span>
            <p className="mb-2 text-lg font-semibold text-slate-900">Start your first notebook</p>
            <p className="mx-auto max-w-md text-sm text-slate-500">
              Import PDFs above to write on, start a blank notebook, or set up a course to bring in its files from the Mac.
            </p>
            <div className="mt-6 flex flex-wrap justify-center gap-2">
              <button disabled={busy} onClick={newBlank} className="btn btn-primary"><Icon name="plus" />New notebook</button>
              <button disabled={busy} onClick={() => setCreatingCourse({})} className="btn btn-secondary"><Icon name="school" />New course</button>
            </div>
          </div>
        ) : !order.length ? (
          searching ? (
            <EmptyLine className="mt-8" title={`No notebooks match “${query.trim()}”`} action={<button onClick={() => { setQuery(""); searchInput.current?.focus(); }} className="btn btn-secondary">Clear search</button>} />
          ) : (
            <EmptyLine className="mt-8" title={path.length ? "This folder is empty" : "Nothing at the top level"} message="Drop PDFs here or start a notebook."
              action={<button disabled={busy} onClick={newBlank} className="btn btn-primary"><Icon name="plus" />New notebook</button>} />
          )
        ) : (
          <>
            {!searching && path.at(-1)?.data.course && <CodePracticeList courseId={current} />}
            {/* In the grid, each group has a heading; the counts line is for the list and searches. */}
            <div className={view === "grid" && !searching ? "sr-only" : "mb-3 mt-6 flex items-center gap-3"}>
              {view === "list" && (
                <button type="button" role="checkbox" aria-checked={sel.length === order.length ? true : sel.length ? "mixed" : false} aria-label="Select all"
                  onClick={() => (sel.length === order.length ? clearSelection() : setSelected(new Set(order)))}
                  className={`ml-3 flex h-6 w-6 items-center justify-center rounded-full border text-xs ${sel.length ? "border-brand-600 bg-brand-600 text-on-accent" : "border-slate-300 text-transparent"}`}>
                  <Icon name={sel.length && sel.length < order.length ? "minus" : "tick"} />
                </button>
              )}
              <p role="status" className="text-xs font-medium uppercase tracking-wide text-slate-400">
                {[shownFolders.length ? plural(shownFolders.length, "folder") : "", sorted.length || !shownFolders.length ? `${sorted.length} of ${plural(scope.length, "notebook")}` : ""].filter(Boolean).join(" · ")}
                {searching && " found in all folders"}
                {searching && !!path.length && <span className="normal-case tracking-normal"> · new items go to “{path.at(-1)!.data.name}”</span>}
              </p>
            </div>
            {view === "list" ? (
              <ul aria-label="Notebooks and folders" className="card overflow-hidden">{[...shownCourses, ...shownPlain, ...sorted].map(card)}</ul>
            ) : (
              <>
                {grid("Courses", shownCourses, true, "xl:grid-cols-3")}
                {grid("Folders", shownPlain, !shownCourses.length, "lg:grid-cols-3 xl:grid-cols-4")}
                {grid("Notebooks", sorted, !shownFolders.length, "lg:grid-cols-3 xl:grid-cols-4")}
              </>
            )}
            {!sorted.length && !searching && path.length > 0 && <p className="mt-6 text-center text-sm text-slate-400">No notebooks in this folder yet.</p>}
          </>
        )}
        </>}
       </div>
      </main>
      </div>

      {!!cutLive.length && !selecting && (
        <div role="status" data-no-marquee className="card fixed bottom-6 left-1/2 z-40 flex w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 flex-wrap items-center gap-2 py-2 pl-4 pr-2 text-sm text-slate-700 shadow-lift">
          <span className="min-w-0 flex-1">{plural(cutLive.length, "item")} ready to move. Open the folder you want, then paste.</span>
          <button type="button" disabled={busy || !movable(cutLive, current, byId).length} onClick={paste} className="btn btn-primary btn-sm">Paste in {path.at(-1)?.data.name ?? "top level"}</button>
          <button type="button" onClick={() => setCut(null)} className="btn btn-ghost btn-sm">Cancel</button>
        </div>
      )}

      {marquee.box && (
        <div aria-hidden className="pointer-events-none fixed z-30 rounded-sm border border-brand-500 bg-brand-500/10"
          style={{ left: marquee.box.left, top: marquee.box.top, width: marquee.box.right - marquee.box.left, height: marquee.box.bottom - marquee.box.top }} />
      )}

      {selecting && (
        <SelectionBar
          count={sel.length}
          total={order.length}
          busy={busy}
          canMoveUp={canMoveUp(sel)}
          archive={barItems.some((i) => i.kind !== "folder") ? undefined : barItems.every((i) => i.kind === "folder" && i.data.archivedAt) ? "Unarchive" : barItems.some((i) => archived.has(i.id)) ? undefined : "Archive"}
          onArchive={(on) => archiveFolders(sel, on)}
          onSelectAll={() => setSelected(new Set(order))}
          onMove={() => setMoving(sel)}
          onMoveUp={() => moveUp(sel)}
          onGroup={() => setNaming({ group: sel })}
          onDelete={() => setDeleting(sel)}
          onExport={() => exportPdf(sel)}
          exporting={exporting}
          onCancelExport={() => exportAbort.current?.abort()}
          canExport={barItems.some((i) => i.kind === "notebook")}
          onDone={clearSelection}
        />
      )}

      {menu && <ItemMenu x={menu.x} y={menu.y} from={menu.from} entries={menuItems(menu.ids)} onPick={(action) => runMenu(action, menu.ids)} onClose={() => setMenu(null)} />}
      {newMenu && <ItemMenu x={newMenu.x} y={newMenu.y} from={newMenu.from} entries={newMenuEntries} onPick={(action) => runMenu(action, [])} onClose={() => setNewMenu(null)} />}
      {creatingNotebook && <NewNotebookDialog initial={lastPaper()} onCancel={() => setCreatingNotebook(null)} onCreate={(title, paper, pages) => createBlank(title, paper, pages, creatingNotebook.under ?? current)} />}
      {creatingCourse && <NewCourseDialog onCancel={() => setCreatingCourse(null)} onCreate={(name, code) => newCourse(name, code, creatingCourse.under ?? current)} />}
      {renaming && (renaming.kind === "folder"
        ? <FolderNameDialog folder={renaming} onCancel={() => setRenaming(null)} onSave={(name) => rename(renaming, name)} />
        : <RenameDialog notebook={renaming} onCancel={() => setRenaming(null)} onRename={(title) => rename(renaming, title)} />)}
      {naming && <FolderNameDialog count={naming.group?.length} onCancel={() => setNaming(null)} onSave={(name) => (naming.group ? group(naming.group, name) : newFolder(name, naming.under ?? current))} />}
      {moving && <MoveDialog items={resolve(moving)} folders={(folders ?? []).filter((f) => !isHidden(f.id, current, archived, byId))} onCancel={() => setMoving(null)} onMove={(to) => moveTo(moving, to)}
        onCreate={async (name, under) => createFolder(name, under || undefined)} />}
      {deleting && <DeleteDialog items={resolve(deleting)} inside={inside} onCancel={() => setDeleting(null)} onDelete={() => remove(deleting)} />}
      {checkedExport && <FidelityPreviewDialog report={checkedExport.report} onCancel={() => setCheckedExport(null)} onContinue={() => renderPdf(checkedExport.nbs)} />}
      {toast && <UndoToast key={toast.key} message={toast.message} raised={selecting || !!cutLive.length} onUndo={toast.undo && (() => { const undo = toast.undo!; setToast(null); void mutate(undo); })} onClose={() => setToast(null)} />}
    </>
  );
}

// -----------------------------------------------------------------------------------------------

function GroupHeading({ label, first }: { label: string; first?: boolean }) {
  return (
    <h3 aria-hidden className={`mb-3 flex items-center gap-2 text-base font-semibold tracking-tight text-slate-900 ${first ? "mt-5" : "mt-8"}`}>
      {label}
    </h3>
  );
}

type MenuAction = "shelve" | "archive" | "unarchive" | "new-notebook" | "new-course" | "new-folder" | "select-all" | "cut" | "paste" | "open" | "open-tab" | "sources" | "rename" | "move" | "move-up" | "group" | "deselect" | "select" | "delete" | "export-pdf";
export interface MenuEntry<A extends string = MenuAction> { id: A; icon: IconName; label: string; hint?: string; danger?: boolean }

/**
 * A context menu at a point, kept on screen. Closes on Escape, a press outside, scroll or resize. `from` is the
 * button that opened it: a press there is the button's to answer, or closing here would let its click reopen the menu.
 */
export function ItemMenu<A extends string = MenuAction>({ x, y, from, entries, onPick, onClose }: { x: number; y: number; from?: HTMLElement; entries: MenuEntry<A>[]; onPick: (action: A) => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose), button = useRef(from);
  useEffect(() => { close.current = onClose; button.current = from; });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    el.style.left = `${Math.max(8, Math.min(x, window.innerWidth - r.width - 8))}px`;
    el.style.top = `${Math.max(8, y + r.height > window.innerHeight - 8 ? y - r.height : y)}px`;
    el.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [x, y]);
  useEffect(() => {
    const onClose = () => close.current();
    const down = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) onClose(); };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.stopPropagation(); onClose(); button.current?.focus(); }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const rows = Array.from(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
        const i = rows.indexOf(document.activeElement as HTMLElement);
        rows[(i + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length]?.focus();
      }
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("scroll", onClose, true);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("scroll", onClose, true);
    };
  }, []);
  return (
    <div ref={ref} role="menu" data-no-marquee className="card fixed z-50 min-w-52 p-1 shadow-lift" style={{ left: x, top: y }}>
      {entries.map((m) => (
        <button key={m.id} type="button" role="menuitem" onClick={() => { onClose(); onPick(m.id); }}
          className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm outline-none transition-colors hover:bg-slate-100 focus:bg-slate-100 pointer-coarse:py-3 pointer-coarse:text-base ${m.danger ? "text-rose-700" : "text-slate-700"}`}>
          <Icon name={m.icon} className="shrink-0" />
          <span className="flex-1">{m.label}</span>
          {m.hint && <span className="pl-4 text-xs text-slate-400 pointer-coarse:hidden">{m.hint}</span>}
        </button>
      ))}
    </div>
  );
}

/** What can be done with the selection. An action that can't be done with it isn't here. */
export function SelectionBar({ count, total, busy, canMoveUp, canExport, archive, exporting, onSelectAll, onMove, onMoveUp, onGroup, onExport, onArchive, onCancelExport, onDelete, onDone }: {
  count: number; total: number; busy: boolean; canMoveUp: boolean; canExport: boolean; exporting: string | null; onCancelExport?: () => void;
  archive?: "Archive" | "Unarchive"; onArchive?: (on: boolean) => void;
  onSelectAll: () => void; onMove: () => void; onMoveUp: () => void; onGroup: () => void; onExport: () => void; onDelete: () => void; onDone: () => void;
}) {
  return (
    <div role="toolbar" aria-label="Selection" data-no-marquee className="card fixed bottom-6 left-1/2 z-40 flex w-[calc(100%-2rem)] max-w-3xl -translate-x-1/2 flex-wrap items-center gap-1 p-2 text-sm shadow-lift">
      <span role="status" className="px-2 font-medium text-slate-800">{count ? `${count} selected` : "Select items"}</span>
      {count < total && <button type="button" onClick={onSelectAll} className="btn btn-ghost btn-sm">Select all</button>}
      <span className="ml-auto flex flex-wrap items-center gap-1">
        {!!count && <>
          <button type="button" disabled={busy} onClick={onMove} className="btn btn-ghost btn-sm"><Icon name="folderMove" />Move to…</button>
          {canMoveUp && <button type="button" disabled={busy} onClick={onMoveUp} className="btn btn-ghost btn-sm" title="Move to the parent folder"><Icon name="arrowUp" />Move up</button>}
          <button type="button" disabled={busy} onClick={onGroup} className="btn btn-ghost btn-sm"><Icon name="folderPlus" />New folder</button>
          {canExport && <button type="button" disabled={busy || !!exporting} onClick={onExport} className="btn btn-ghost btn-sm" title="Export the selected notebooks as one PDF"><Icon name="fileDown" />{exporting ?? "Export PDF"}</button>}
          {exporting && onCancelExport && <button type="button" onClick={onCancelExport} className="btn btn-ghost btn-sm" data-cancel-export>Cancel</button>}
          {archive && <button type="button" disabled={busy} onClick={() => onArchive?.(archive === "Archive")} className="btn btn-ghost btn-sm"><Icon name="archive" />{archive}</button>}
          <button type="button" disabled={busy} onClick={onDelete} className="btn btn-ghost btn-sm !text-rose-700 hover:!bg-rose-50"><Icon name="trash" />Delete</button>
        </>}
        <button type="button" onClick={onDone} aria-label="Clear selection" title="Clear selection (Esc)" className="icon-btn h-8 w-8"><Icon name="x" /></button>
      </span>
    </div>
  );
}

export function RenameDialog({ notebook, onCancel, onRename }: { notebook: NotebookEntity; onCancel: () => void; onRename: (title: string) => void }) {
  const [title, setTitle] = useState(notebook.data.title);
  return (
    <Dialog title="Rename notebook" onClose={onCancel} onSubmit={() => { if (title.trim()) onRename(title.trim()); }}>
      <label className="mt-4 block">
        <span className="sr-only">Notebook title</span>
        <input data-autofocus value={title} onChange={(e) => setTitle(e.target.value)} className="field" />
      </label>
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="btn btn-secondary">Cancel</button>
        <button type="submit" disabled={!title.trim()} className="btn btn-primary">Rename</button>
      </div>
    </Dialog>
  );
}

/** Names a new folder, renames one, or (with `count`) names the folder the selection goes into. */
export function FolderNameDialog({ folder, count, onCancel, onSave }: { folder?: FolderEntity; count?: number; onCancel: () => void; onSave: (name: string) => void }) {
  const [name, setName] = useState(folder?.data.name ?? "");
  return (
    <Dialog title={folder ? "Rename folder" : count ? `New folder with ${plural(count, "item")}` : "New folder"} onClose={onCancel} onSubmit={() => { if (name.trim()) onSave(name.trim()); }}>
      <label className="mt-4 block">
        <span className="sr-only">Folder name</span>
        <input data-autofocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Folder name" maxLength={200} className="field" />
      </label>
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="btn btn-secondary">Cancel</button>
        <button type="submit" disabled={!name.trim()} className="btn btn-primary">{folder ? "Rename" : "Create"}</button>
      </div>
    </Dialog>
  );
}

/** Creates a folder configured as a course (name + Mac folder code), then opens its Sources. */
export function NewCourseDialog({ onCancel, onCreate }: { onCancel: () => void; onCreate: (name: string, code: string) => void }) {
  const [name, setName] = useState("");
  const [customCode, setCustomCode] = useState<string | null>(null);
  const code = customCode ?? (name.trim() ? suggestCode(name) : "");
  const trimmedName = name.trim();
  const trimmedCode = code.trim();
  const codeOk = COURSE_RE.test(trimmedCode);
  return (
    <Dialog
      title="New course"
      onClose={onCancel}
      onSubmit={() => { if (trimmedName && codeOk) onCreate(trimmedName, trimmedCode); }}
    >
      <div className="mt-4 space-y-3">
        <label className="block">
          <span className="mb-1 block text-sm font-medium text-slate-800">Course name</span>
          <input
            data-autofocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. CS2040S Data Structures"
            maxLength={200}
            className="field"
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-sm font-medium text-slate-800">Course code</span>
          <input
            value={code}
            onChange={(e) => setCustomCode(e.target.value)}
            placeholder="e.g. CS2040S"
            maxLength={64}
            className="field"
          />
          <span className="mt-1 block text-xs text-slate-500">
            Files go in <code className="rounded bg-slate-100 px-1">~/padSync/Courses/{trimmedCode || "…"}/</code> on the Mac.
          </span>
          {!!trimmedCode && !codeOk && (
            <span className="mt-1 block text-xs text-rose-700">Letters, digits, spaces and . _ - only.</span>
          )}
        </label>
      </div>
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="btn btn-secondary">Cancel</button>
        <button type="submit" disabled={!trimmedName || !codeOk} className="btn btn-primary">Create course</button>
      </div>
    </Dialog>
  );
}

/**
 * Picks where the items go. A folder can't move into itself or a folder inside it, and a new
 * folder can be made on the way.
 */
export function MoveDialog({ items, folders, onCancel, onMove, onCreate }: {
  items: Item[]; folders: FolderEntity[]; onCancel: () => void; onMove: (folderId: string) => void; onCreate?: (name: string, under: string) => Promise<string>;
}) {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const froms = new Set(items.map((i) => folderOf(i, byId)));
  const from = froms.size === 1 ? [...froms][0] : null;
  // Items from different folders start with nothing chosen, so the move is a deliberate pick.
  const [to, setTo] = useState<string | null>(from);
  const [adding, setAdding] = useState<string | null>(null);
  const blocked = (id: string) => items.some((i) => i.kind === "folder" && id && isWithin(id, i.id, byId));
  // Depth-first, so each folder sits under its parent. Moving folders and what's inside them are left out.
  const rows: { id: string; name: string; depth: number }[] = [{ id: "", name: "Library (top level)", depth: 0 }];
  const walk = (parent: string, depth: number) => {
    for (const f of sortFolders(folders.filter((f) => folderOf(f, byId) === parent))) {
      if (blocked(f.id)) continue;
      rows.push({ id: f.id, name: f.data.name, depth });
      walk(f.id, depth + 1);
    }
  };
  walk("", 1);
  const canMove = to !== null && movable(items, to, byId).length > 0;
  const create = async () => {
    const name = adding?.trim();
    if (!name || !onCreate) return;
    setAdding(null);
    setTo(await onCreate(name, to ?? ""));
  };
  const title = items.length === 1 ? `Move “${itemName(items[0])}”` : `Move ${plural(items.length, "item")}`;
  return (
    <Dialog title={title} onClose={onCancel} onSubmit={() => { if (adding !== null) void create(); else if (canMove) onMove(to!); }}>
      <div role="radiogroup" aria-label="Destination folder" className="mt-4 max-h-80 space-y-0.5 overflow-y-auto rounded-xl border border-slate-200 p-1">
        {rows.map((r) => (
          <label key={r.id} onDoubleClick={() => { if (movable(items, r.id, byId).length) onMove(r.id); }}
            className={`flex cursor-pointer items-center gap-2 rounded-lg py-2 pr-2 text-sm ${to === r.id ? "bg-brand-50 text-brand-800" : "text-slate-700 hover:bg-slate-50"}`} style={{ paddingLeft: 8 + r.depth * 16 }}>
            <input type="radio" name="destination" checked={to === r.id} onChange={() => setTo(r.id)} className="sr-only" />
            <Icon name={r.id ? "folder" : "notebook"} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate">{r.name}</span>
            {r.id === from && <span className="shrink-0 text-xs text-slate-400">Current</span>}
          </label>
        ))}
      </div>
      {onCreate && (adding === null ? (
        <button type="button" onClick={() => setAdding("")} className="btn btn-ghost btn-sm mt-2"><Icon name="folderPlus" />New folder in {to ? `“${byId.get(to)?.data.name}”` : "the top level"}</button>
      ) : (
        <div className="mt-2 flex gap-2">
          <label className="min-w-0 flex-1">
            <span className="sr-only">New folder name</span>
            <input data-autofocus autoFocus value={adding} onChange={(e) => setAdding(e.target.value)} placeholder="Folder name" maxLength={200} className="field" />
          </label>
          <button type="button" onClick={() => setAdding(null)} className="btn btn-secondary">Cancel</button>
          <button type="button" disabled={!adding.trim()} onClick={() => void create()} className="btn btn-secondary">Create</button>
        </div>
      ))}
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="btn btn-secondary">Cancel</button>
        <button type="submit" data-autofocus={adding === null || undefined} disabled={!canMove && adding === null} className="btn btn-primary">{to === null ? "Choose a folder" : `Move to ${to ? `“${byId.get(to)?.data.name}”` : "top level"}`}</button>
      </div>
    </Dialog>
  );
}

export function DeleteDialog({ items, inside, onCancel, onDelete }: { items: Item[]; inside?: (id: string) => number; onCancel: () => void; onDelete: () => void }) {
  const folders = items.filter((i) => i.kind === "folder");
  const notebooks = items.length - folders.length;
  const kept = folders.reduce((n, f) => n + (inside?.(f.id) ?? 0), 0);
  const title = items.length === 1 ? `Delete “${itemName(items[0])}”?` : `Delete ${plural(items.length, "item")}?`;
  return (
    <Dialog title={title} onClose={onCancel} onSubmit={onDelete}>
      <div className="mt-2 space-y-1 break-words text-sm text-slate-500">
        {!!notebooks && <p>{notebooks === 1 && items.length === 1 ? "The notebook and its pages are" : `${plural(notebooks, "notebook")} and their pages are`} removed from all your devices.</p>}
        {!!folders.length && <p>{kept ? `Nothing else inside ${folders.length === 1 ? "the folder" : "these folders"} is deleted: it moves up a level.` : folders.length === 1 ? "The folder is empty." : "The folders are removed."}</p>}
        <p>You can undo this for a few seconds.</p>
      </div>
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="btn btn-secondary">Cancel</button>
        <button type="submit" data-autofocus className="btn btn-secondary !border-rose-200 !text-rose-700 hover:!bg-rose-50"><Icon name="trash" />Delete</button>
      </div>
    </Dialog>
  );
}

