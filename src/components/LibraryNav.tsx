import { useLiveQuery } from "dexie-react-hooks";
import { Link } from "react-router";
import { useSyncExternalStore, type DragEvent, type ReactNode } from "react";
import { isGuest } from "@/lib/guest";
import { archivedFolders, folderOf, sortFolders, twinPlaces } from "@/lib/library";
import { courseSources, pendingFiles } from "@/lib/sources";
import { jobLabels, useCourseJobs } from "@/lib/course-jobs";
import type { FolderEntity, NotebookEntity, SourceEntity } from "@/lib/types";
import { Icon, Logo } from "./Icons";
import { CountBadge } from "./Quiet";
import { SyncBadge } from "./SyncBadge";
import { CardsLink } from "./cards/CardsLink";

const noSubscribe = () => () => {};

// Keep main destinations fixed. Collections and recently opened notebooks scroll separately.
export interface DropHandlers {
  onDragOver: (e: DragEvent) => void;
  onDragLeave: (e: DragEvent) => void;
  onDrop: (e: DragEvent) => void;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** The library's "folder" when the Books shelf is open (Bookshelf.tsx). */
export const BOOKS = "books";
/** The library's "folder" when the Archive is open (ArchiveList.tsx). */
export const ARCHIVE = "archive";
export const FOLDER_KEY = "padsync.library.folder";
export const sourcesHref = (courseId: string) => `/sources?course=${encodeURIComponent(courseId)}`;

const rowClass = (here: boolean, drop: boolean) =>
  `flex w-full min-w-0 items-center gap-3 rounded-[10px] px-3 py-2.5 text-left text-sm transition-colors pointer-coarse:min-h-11 ${
    drop ? "bg-brand-100 text-brand-800 ring-2 ring-brand-400"
    : here ? "bg-slate-100 font-medium text-slate-900"
    : "text-slate-700 hover:bg-slate-50"}`;

export function LibrarySidebar({ folders, path, shelf, archive = false, recent = [], busyCourses, ipad, resume, sync, dropHandlers, dropTarget, onOpen, onOpenNotebook, onNewCourse, onNewFolder }: {
  folders: FolderEntity[];
  /** The open folder's path from the top level; empty at the top level. */
  path: FolderEntity[];
  recent?: NotebookEntity[];
  shelf: boolean;
  /** The Archive is open. */
  archive?: boolean;
  /** Courses with a job running on the Mac. */
  busyCourses: ReadonlySet<string>;
  /** The notebook open on the iPad, to follow from here. */
  ipad?: NotebookEntity;
  /** A session left on that notebook to resume (its page, chat, lecture): Resume shows on its row. */
  resume?: () => void;
  /** Whether the sync badge sits here (it's in the top bar when the sidebar is a drawer). */
  sync: boolean;
  dropHandlers?: DropHandlers;
  dropTarget: string | null;
  onOpen: (folderId: string) => void;
  onOpenNotebook?: (id: string) => void;
  onNewCourse: () => void;
  onNewFolder: () => void;
}) {
  const guest = useSyncExternalStore(noSubscribe, isGuest, () => false);
  const byId = new Map(folders.map((f) => [f.id, f]));
  const archived = archivedFolders(byId);
  const putAway = path.some((f) => archived.has(f.id));
  const current = shelf ? BOOKS : archive || putAway ? ARCHIVE : path.at(-1)?.id ?? "";
  const onPath = new Set(path.map((f) => f.id));
  const top = sortFolders(folders.filter((f) => !folderOf(f, byId) && !archived.has(f.id)));
  // One tree: courses first, then folders (P-16).
  const tree = [...top.filter((f) => f.data.course?.code), ...top.filter((f) => !f.data.course?.code)];
  // Two notebooks with one name here: each also says which course it's in.
  const twins = twinPlaces(ipad ? [...recent, ipad] : recent, byId);
  const placed = (nb: NotebookEntity) => (twins.has(nb.id) ? `${twins.get(nb.id)}: ${nb.data.title}` : nb.data.title);

  // The open folder's ancestors unfold, so where you are shows in the sidebar too.
  const row = (f: FolderEntity, depth: number): ReactNode => {
    const children = onPath.has(f.id) ? sortFolders(folders.filter((c) => folderOf(c, byId) === f.id && !archived.has(c.id))) : [];
    const course = !!f.data.course?.code;
    return (
      <li key={f.id}>
        <button type="button" onClick={() => onOpen(f.id)} data-drop={f.id} {...dropHandlers} aria-current={f.id === current ? "page" : undefined}
          title={f.data.name} className={rowClass(f.id === current, dropTarget === f.id)} style={depth ? { paddingLeft: 10 + depth * 14 } : undefined}>
          <Icon name={course ? "school" : "folder"} className="shrink-0 text-slate-500" />
          <span className="min-w-0 flex-1 truncate">{f.data.name}</span>
          {busyCourses.has(f.id)
            ? <><Icon name="refresh" className="shrink-0 animate-spin text-brand-600 motion-reduce:animate-none" /><span className="sr-only">Working on the Mac</span></>
            : course && <CourseFilesBadge courseId={f.id} />}
        </button>
        {!!children.length && <ul>{children.map((c) => row(c, depth + 1))}</ul>}
      </li>
    );
  };

  return (
    <nav aria-label="Library" className="workspace-nav flex h-full flex-col gap-5 overflow-y-auto px-3 py-5">
      <div className="flex flex-wrap items-center gap-2.5 px-2">
        <Logo />
        <span className="text-lg font-semibold tracking-tight text-slate-900">padSync</span>
        {sync && <span className="ml-auto"><SyncBadge side /></span>}
      </div>

      <ul className="space-y-0.5">
        <li>
          <button type="button" onClick={() => onOpen("")} data-drop="" {...dropHandlers} aria-current={!current ? "page" : undefined} className={rowClass(!current, dropTarget === "")}>
            <Icon name="library" className="shrink-0 text-slate-500" />
            <span className="flex-1">Library</span>
          </button>
        </li>
        <li><CardsLink className={rowClass(false, false)} /></li>
        <li>
          <button type="button" onClick={() => onOpen(BOOKS)} data-drop={BOOKS} {...dropHandlers} aria-current={shelf ? "page" : undefined} className={rowClass(shelf, dropTarget === BOOKS)}>
            <Icon name="book" className="shrink-0 text-slate-500" />
            <span className="flex-1">Books</span>
          </button>
        </li>
        {ipad && (
          <li className="group flex items-center" {...(resume ? { "data-resume-session": "" } : {})}>
            <Link to={`/notebook?id=${ipad.id}`} onClick={() => onOpenNotebook?.(ipad.id)} title={`On your iPad: ${placed(ipad)}`} className={`${rowClass(false, false)} flex-1`}>
              <Icon name="tablet" className="shrink-0 text-slate-500" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs text-slate-500">On your iPad{twins.has(ipad.id) && ` · ${twins.get(ipad.id)}`}</span>
                <span className="block truncate">{ipad.data.title}</span>
              </span>
            </Link>
            {resume && (
              <button type="button" className="btn btn-secondary btn-sm shrink-0" title="Continue where you were on your iPad" onClick={resume}>
                Resume
              </button>
            )}
          </li>
        )}
      </ul>

      <div className="min-h-24 flex-1 space-y-6 overflow-y-auto">
        {!!recent.length && (
          <section aria-labelledby="nav-recent">
            <h2 id="nav-recent" className="section-label mb-2 px-3">Continue</h2>
            <ul className="space-y-0.5">
              {recent.map((nb) => (
                <li key={nb.id}>
                  <Link className={rowClass(false, false)} title={placed(nb)} to={`/notebook?id=${nb.id}`}
                    onClick={() => onOpenNotebook?.(nb.id)}>
                    <Icon name="clock" className="shrink-0 text-slate-500" />
                    <span className="min-w-0 flex-1">
                      {twins.has(nb.id) && <span className="block truncate text-xs text-slate-500">{twins.get(nb.id)}</span>}
                      <span className="block truncate">{nb.data.title}</span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        )}
        <section aria-label="Collections">
          <div className="mb-1 flex items-center px-2.5">
            <h2 className="section-label flex-1">Collections</h2>
            <button type="button" onClick={onNewCourse} aria-label="New course" title="New course" className="icon-btn -mr-1 h-6 w-6 text-sm pointer-coarse:mr-0 pointer-coarse:h-11 pointer-coarse:w-11"><Icon name="school" /></button>
            <button type="button" onClick={onNewFolder} aria-label="New folder" title="New folder" className="icon-btn -mr-1 h-6 w-6 text-sm pointer-coarse:mr-0 pointer-coarse:h-11 pointer-coarse:w-11"><Icon name="plus" /></button>
          </div>
          <ul className="space-y-0.5">
            {tree.map((f) => row(f, 0))}
          </ul>
        </section>
      </div>

      {/* In guest mode its banner sits in the bottom-left corner: Settings stays clear above it. */}
      <div className={`mt-auto border-t border-slate-200 pt-3${guest ? " pb-12" : ""}`}>
        {(archived.size > 0 || archive) && (
          <button type="button" onClick={() => onOpen(ARCHIVE)} aria-current={current === ARCHIVE ? "page" : undefined} className={rowClass(current === ARCHIVE, false)}>
            <Icon name="archive" className="shrink-0" />Archive
          </button>
        )}
        <Link to="/settings" className={rowClass(false, false)}><Icon name="settings" className="shrink-0" />Settings</Link>
      </div>
    </nav>
  );
}

/** A course's files on the Mac, without the ones gone from its folder; undefined while they load. */
function useCourseFiles(courseId: string): SourceEntity[] | undefined {
  const sources = useLiveQuery(() => courseSources(courseId), [courseId]);
  return Array.isArray(sources) ? (sources as SourceEntity[]).filter((s) => s.data.state !== "deleted") : undefined;
}

/** How many of a course's files are new, changed or failed. A running job's spinner replaces it. */
function CourseFilesBadge({ courseId }: { courseId: string }) {
  const { count, reasons } = pendingFiles(useCourseFiles(courseId) ?? []);
  return count ? <span title={`Files: ${reasons.join(" · ")}`}><CountBadge value={count} tone="warn" /></span> : null;
}

/** The course the open folder belongs to: its sources on the Mac, what's new there, and what's running. */
export function CourseBanner({ course, inside }: { course: FolderEntity; inside: boolean }) {
  const code = course.data.course?.code ?? "";
  const jobs = useCourseJobs(course.id);
  const list = useCourseFiles(course.id);
  const pending = pendingFiles(list ?? []).reasons;
  const job = jobs[0];
  const status = job
    ? `${jobLabels(job).running}${jobs.length > 1 ? ` +${jobs.length - 1}` : ""}${job.status === "away" ? " · waiting for the Mac" : "…"}`
    : list === undefined ? "…"
    : !list.length ? `No files yet. Put them in ~/padSync/Courses/${code}/ on the Mac, then Scan folder.`
    : [plural(list.length, "file"), ...(pending.length ? pending : ["all processed"])].join(" · ");
  // One slim line (P-15, P-03): where the course's files stand, and one way in.
  return (
    <Link to={sourcesHref(course.id)} data-no-marquee
      className="mb-4 flex min-w-0 items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors hover:bg-slate-50">
      <Icon name="school" className="shrink-0 text-slate-500" />
      <span className="shrink-0 font-medium text-slate-900">{inside ? `${code} sources` : "Sources"}</span>
      <span className={`flex min-w-0 flex-1 items-center gap-1.5 truncate ${pending.length && !job ? "text-amber-700" : "text-slate-500"}`}>
        {job && <Icon name="refresh" className="shrink-0 animate-spin motion-reduce:animate-none" />}
        <span className="truncate">{status}</span>
      </span>
      <span className="shrink-0 text-slate-500">Open<Icon name="chevronRight" className="-mr-1 inline" /></span>
    </Link>
  );
}
