"use client";
import Link from "next/link";
import { useLiveQuery } from "dexie-react-hooks";
import { useSyncExternalStore, type DragEvent, type ReactNode } from "react";
import { isGuest } from "@/lib/guest";
import { folderOf, sortFolders } from "@/lib/library";
import { courseSources } from "@/lib/sources";
import { LABELS as JOB_LABELS, useCourseJobs } from "@/lib/course-jobs";
import type { FolderEntity, NotebookEntity, SourceEntity } from "@/lib/types";
import { Icon, Logo } from "./Icons";
import { SyncBadge } from "./SyncBadge";
import { CardsLink } from "./cards/CardsLink";

const noSubscribe = () => () => {};

// The library's sidebar and course banner (Library.tsx). The sidebar is where you go: all
// notebooks, the cards, each course and folder (each also a drop target), the Books shelf with the
// books being read, and the notebook open on the iPad. A course's sources get a banner at the top of the course instead of a header button.

export interface DropHandlers {
  onDragOver: (e: DragEvent) => void;
  onDragLeave: (e: DragEvent) => void;
  onDrop: (e: DragEvent) => void;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** The library's "folder" when the Books shelf is open (Bookshelf.tsx). */
export const BOOKS = "books";
export const sourcesHref = (courseId: string) => `/sources?course=${encodeURIComponent(courseId)}`;

const rowClass = (here: boolean, drop: boolean) =>
  `flex w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors pointer-coarse:min-h-11 ${
    drop ? "bg-brand-100 text-brand-800 ring-2 ring-brand-400"
    : here ? "bg-brand-50 font-medium text-brand-800"
    : "text-slate-700 hover:bg-slate-100"}`;

export function LibrarySidebar({ folders, path, notebookCount, books, shelf, onImportBook, busyCourses, ipad, sync, dropHandlers, dropTarget, onOpen, onOpenNotebook, onNewCourse, onNewFolder }: {
  folders: FolderEntity[];
  /** The open folder's path from the top level; empty at the top level. */
  path: FolderEntity[];
  notebookCount?: number;
  /** The books on the shelf, and whether it's open. */
  books: NotebookEntity[];
  shelf: boolean;
  onImportBook: () => void;
  /** Courses with a job running on the Mac. */
  busyCourses: ReadonlySet<string>;
  /** The notebook open on the iPad, to follow from here. */
  ipad?: NotebookEntity;
  /** Whether the sync badge sits here (it's in the top bar when the sidebar is a drawer). */
  sync: boolean;
  dropHandlers: DropHandlers;
  dropTarget: string | null;
  onOpen: (folderId: string) => void;
  onOpenNotebook: (id: string) => boolean;
  onNewCourse: () => void;
  onNewFolder: () => void;
}) {
  const guest = useSyncExternalStore(noSubscribe, isGuest, () => false);
  const byId = new Map(folders.map((f) => [f.id, f]));
  const current = shelf ? BOOKS : path.at(-1)?.id ?? "";
  // The books being read, last opened first, so the one you're in is a tap away.
  const reading = books.filter((b) => (b.data.reading?.reached ?? 0) > 0 && !b.data.reading?.finishedAt).sort((a, b) => b.hlc.localeCompare(a.hlc)).slice(0, 3);
  const onPath = new Set(path.map((f) => f.id));
  const top = sortFolders(folders.filter((f) => !folderOf(f, byId)));
  const courses = top.filter((f) => f.data.course?.code);
  const plain = top.filter((f) => !f.data.course?.code);

  // The open folder's ancestors unfold, so where you are shows in the sidebar too.
  const row = (f: FolderEntity, depth: number): ReactNode => {
    const children = onPath.has(f.id) ? sortFolders(folders.filter((c) => folderOf(c, byId) === f.id)) : [];
    const course = !!f.data.course?.code;
    return (
      <li key={f.id}>
        <button type="button" onClick={() => onOpen(f.id)} data-drop={f.id} {...dropHandlers} aria-current={f.id === current ? "page" : undefined}
          title={f.data.name} className={rowClass(f.id === current, dropTarget === f.id)} style={depth ? { paddingLeft: 10 + depth * 14 } : undefined}>
          <Icon name={course ? "school" : "folder"} className={`shrink-0 ${course ? "text-emerald-600" : "text-slate-400"}`} />
          <span className="min-w-0 flex-1 truncate">{f.data.name}</span>
          {busyCourses.has(f.id) && <><Icon name="refresh" className="shrink-0 animate-spin text-brand-600 motion-reduce:animate-none" /><span className="sr-only">Working on the Mac</span></>}
        </button>
        {!!children.length && <ul>{children.map((c) => row(c, depth + 1))}</ul>}
      </li>
    );
  };

  return (
    <nav aria-label="Library" className="flex h-full flex-col gap-5 overflow-y-auto px-3 py-4">
      <div className="flex items-center gap-2.5 px-1.5">
        <Logo />
        <span className="text-lg font-semibold tracking-tight text-slate-900">padSync</span>
        {sync && <span className="ml-auto"><SyncBadge side /></span>}
      </div>

      <ul className="space-y-0.5">
        <li>
          <button type="button" onClick={() => onOpen("")} data-drop="" {...dropHandlers} aria-current={!current ? "page" : undefined} className={rowClass(!current, dropTarget === "")}>
            <Icon name="notebook" className="shrink-0" />
            <span className="flex-1">All notebooks</span>
            {notebookCount !== undefined && <span className="text-xs tabular-nums text-slate-400">{notebookCount}</span>}
          </button>
        </li>
        <li><CardsLink className={rowClass(false, false)} /></li>
      </ul>

      {ipad && (
        <Link href={`/notebook?id=${ipad.id}`} onClick={(e) => { if (onOpenNotebook(ipad.id)) e.preventDefault(); }}
          className="flex items-center gap-2.5 rounded-xl border border-brand-200 bg-brand-50 px-2.5 py-2 text-sm text-brand-800 transition-colors hover:bg-brand-100">
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-brand-600 text-on-accent"><Icon name="tablet" /></span>
          <span className="min-w-0 flex-1">
            <span className="block text-xs text-brand-700">On your iPad</span>
            <span className="block truncate font-medium" title={ipad.data.title}>{ipad.data.title}</span>
          </span>
          <span className="shrink-0 text-xs font-medium">Follow</span>
        </Link>
      )}

      <SidebarGroup title="Courses" addLabel="New course" onAdd={onNewCourse}>
        {courses.length
          ? <ul className="space-y-0.5">{courses.map((f) => row(f, 0))}</ul>
          : <p className="px-2.5 text-xs text-slate-400">A course keeps a class&apos;s notebooks with its files from the Mac.</p>}
      </SidebarGroup>

      <SidebarGroup title="Books" addLabel="Import book" onAdd={onImportBook}>
        <ul className="space-y-0.5">
          <li>
            <button type="button" onClick={() => onOpen(BOOKS)} data-drop={BOOKS} {...dropHandlers} aria-current={shelf ? "page" : undefined} className={rowClass(shelf, dropTarget === BOOKS)}>
              <Icon name="book" className="shrink-0 text-amber-600" />
              <span className="flex-1">Bookshelf</span>
              <span className="text-xs tabular-nums text-slate-400">{books.length}</span>
            </button>
          </li>
          {reading.map((b) => (
            <li key={b.id}>
              <Link href={`/notebook?id=${b.id}`} onClick={(e) => { if (onOpenNotebook(b.id)) e.preventDefault(); }} title={b.data.title} className={`${rowClass(false, false)} pl-8`}>
                <span className="min-w-0 flex-1 truncate">{b.data.title}</span>
              </Link>
            </li>
          ))}
        </ul>
      </SidebarGroup>

      {!!plain.length && (
        <SidebarGroup title="Folders" addLabel="New folder" onAdd={onNewFolder}>
          <ul className="space-y-0.5">{plain.map((f) => row(f, 0))}</ul>
        </SidebarGroup>
      )}

      {/* In guest mode its banner sits in the bottom-left corner: Settings stays clear above it. */}
      <div className={`mt-auto border-t border-slate-100 pt-3${guest ? " pb-12" : ""}`}>
        <Link href="/settings" className={rowClass(false, false)}><Icon name="settings" className="shrink-0" />Settings</Link>
      </div>
    </nav>
  );
}

function SidebarGroup({ title, addLabel, onAdd, children }: { title: string; addLabel: string; onAdd: () => void; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <div className="mb-1 flex items-center px-2.5">
        <h2 className="flex-1 text-xs font-semibold uppercase tracking-wide text-slate-400">{title}</h2>
        <button type="button" onClick={onAdd} aria-label={addLabel} title={addLabel} className="icon-btn -mr-1 h-6 w-6 text-sm pointer-coarse:h-9 pointer-coarse:w-9"><Icon name="plus" /></button>
      </div>
      {children}
    </section>
  );
}

/** The course the open folder belongs to: its sources on the Mac, what's new there, and what's running. */
export function CourseBanner({ course, inside }: { course: FolderEntity; inside: boolean }) {
  const code = course.data.course?.code ?? "";
  const sources = useLiveQuery(() => courseSources(course.id), [course.id]);
  const jobs = useCourseJobs(course.id);
  const list = Array.isArray(sources) ? (sources as SourceEntity[]).filter((s) => s.data.state !== "deleted") : undefined;
  const count = (state: SourceEntity["data"]["state"]) => list?.filter((s) => s.data.state === state).length ?? 0;
  const pending = [count("new") && `${count("new")} new`, count("changed") && `${count("changed")} changed`, count("failed") && `${count("failed")} failed`].filter(Boolean);
  const job = jobs[0];
  const status = job
    ? `${JOB_LABELS[job.kind].running}${jobs.length > 1 ? ` +${jobs.length - 1}` : ""}${job.status === "away" ? " · waiting for the Mac" : "…"}`
    : list === undefined ? "…"
    : !list.length ? `No files yet. Put them in ~/padSync/Courses/${code}/ on the Mac, then update sources.`
    : [plural(list.length, "file"), ...(pending.length ? pending : ["all processed"])].join(" · ");
  return (
    <Link href={sourcesHref(course.id)} data-no-marquee
      className="card mb-6 flex flex-wrap items-center gap-x-4 gap-y-3 p-4 transition-[box-shadow,transform] hover:shadow-lift motion-safe:hover:-translate-y-px">
      <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-emerald-50 text-xl text-emerald-700"><Icon name="school" /></span>
      <span className="min-w-0 flex-1 basis-56">
        <span className="block font-medium text-slate-900">{inside ? `${code} sources and study pages` : "Sources and study pages"}</span>
        <span className={`mt-0.5 flex min-w-0 items-center gap-1.5 text-sm ${job ? "text-brand-700" : pending.length ? "text-amber-700" : "text-slate-500"}`}>
          {job && <Icon name="refresh" className="shrink-0 animate-spin motion-reduce:animate-none" />}
          <span className="min-w-0">{status}</span>
        </span>
      </span>
      <span className="btn btn-secondary shrink-0">Open sources<Icon name="chevronRight" className="-mr-1" /></span>
    </Link>
  );
}
