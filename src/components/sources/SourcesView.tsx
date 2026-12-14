import { useLiveQuery } from "dexie-react-hooks";
import { EmptyLine } from "../Quiet";
import { FOLDER_KEY, LibrarySidebar, sourcesHref } from "../LibraryNav";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import "@/lib/rich-styles";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { db } from "@/lib/db";
import { useStoredState } from "@/lib/hooks";
import {
  COURSE_RE,
  courseSources,
  markProcessed,
  orphans,
  removeSource,
  restoreOrphan,
  sourceTrace,
  suggestCode,
  traceSummary,
  type TraceItem,
} from "@/lib/sources";
import { listFolders, putEntities } from "@/lib/store";
import type { FolderEntity, ProcessedInfo, SourceClass, SourceEntity, SourceState } from "@/lib/types";
import { Dialog } from "../Dialog";
import { Icon, type IconName } from "../Icons";
import { SyncBadge } from "../SyncBadge";
import { PipelineWorkspace } from "./PipelineWorkspace";
import { PipelinePanel } from "./PipelinePanel";
import { defaultSourcesTab, initialNarrowPane, visiblePanes, type NarrowPane, type SourcesTab } from "./layout";
import { changeControls, commandGuide, pipelineCommand, readWorkspace } from "@/lib/pipeline-workspace";
import { cancelCourseJob, courseKeys, startPipeline, startScan, useCourseJobs, useCourseValue } from "@/lib/course-jobs";
import { SourcePreview, type PreviewText } from "./SourcePreview";
import { ChatPanel } from "../chat/ChatPanel";
import type { ContextHandle } from "../chat/ContextPicker";
import { useLecternHost } from "@/lib/lectern";
import { sourcesBundle } from "@/lib/source-files";
import { CourseOffline } from "./CourseOffline";
import { AUTHORITY_TAG, sourceAuthority } from "@/lib/evidence-check";
import { updateData } from "@/lib/store";
import type { SourceData } from "@/lib/types";
import { CoursePractice } from "./CoursePractice";
import { StudyTools } from "./StudyTools";
import { CourseExports } from "./CourseExports";

// A course's sources (docs/developer/10-courses-and-pipeline.md), laid out like a notebook: the files Update sources found in
// the course's folder on the Mac on the left (their state, ticks to process), the one picked in the
// middle, read from the Mac (SourcePreview), and on the right a chat about the files, the study
// pages the pipeline makes from them, and the orphan tray. Removing a file shows what it fed first.

const CLASSES: { key: SourceClass; label: string; icon: IconName }[] = [
  { key: "admin", label: "Admin", icon: "clock" },
  { key: "video", label: "Video", icon: "video" },
  { key: "readable", label: "Readable", icon: "book" },
  { key: "problem", label: "Problems", icon: "target" },
  { key: "interactive", label: "Interactive", icon: "pointer" },
];
const CLASS_ICON = Object.fromEntries(CLASSES.map((c) => [c.key, c.icon])) as Record<SourceClass, IconName>;

/** Label, pill tone, and the dot and bar colour for each state. */
const STATE: Record<SourceState, [string, string, string]> = {
  new: ["New", "bg-sky-50 text-sky-700", "bg-sky-500"],
  changed: ["Changed", "bg-amber-50 text-amber-800", "bg-amber-500"],
  processed: ["Processed", "bg-emerald-50 text-emerald-700", "bg-emerald-500"],
  failed: ["Failed", "bg-rose-50 text-rose-700", "bg-rose-500"],
  deleted: ["Gone", "bg-slate-100 text-slate-500", "bg-slate-400"],
};

const dirOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");


const size = (n: number) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : n < 1e9 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e9).toFixed(2)} GB`);

export default function SourcesView() {
  const [params] = useSearchParams();
  const courseId = params.get("course");
  // Re-read the saved file on each course change and drop the previous course's selection.
  if (courseId && params.get("panel") === "materials") return <MaterialsPanel key={courseId} courseId={courseId} />;
  return courseId ? <CourseSources key={courseId} courseId={courseId} params={params} /> : <CourseIndex missing={false} />;
}

/** The Mac board opens just the course controls in a sheet. Keep job ownership, proposal
 * review and the preview of changes to existing notebooks in the same place as the browser. */
function MaterialsPanel({ courseId }: { courseId: string }) {
  const folder = useLiveQuery(async () => ((await db.entities.get(courseId)) as FolderEntity | undefined) ?? null, [courseId]);
  const sources = useLiveQuery(() => courseSources(courseId), [courseId]);
  const [notes, setNotes] = useCourseValue<string | null>(courseKeys(courseId).notes, null);
  const [error, setError] = useState("");
  const code = folder?.data.course?.code;
  if (folder === undefined || !sources) return <p className="p-6" role="status">Loading course…</p>;
  if (!folder || folder.deleted || folder.kind !== "folder" || !code)
    return <p className="p-6" role="status">Waiting for this course to sync. Check that you’re signed in to the same account on this Mac.</p>;
  const pending = sources.filter((s) => ["new", "changed", "failed"].includes(s.data.state));
  return (
    <main className="h-dvh overflow-y-auto bg-slate-50 p-5 text-slate-800">
      <section className="mb-4 rounded-2xl border border-slate-200 bg-white p-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-base font-semibold">{code} · Course files</h1>
            <p className="mt-1 text-sm text-slate-600">{sources.filter((s) => s.data.state !== "deleted").length} in folder · {pending.length} to process</p>
          </div>
          <div className="w-64"><UpdateBar courseId={courseId} code={code} onError={setError} /></div>
        </div>
        {!!pending.length && <details className="mt-2 text-sm">
          <summary className="cursor-pointer">Files to process</summary>
          {pending.map((s) => <p className="mt-1 break-words" key={s.id}>{STATE[s.data.state][0]} · {s.data.path}</p>)}
        </details>}
      </section>
      {error && <p role="alert" className="mb-3 text-sm text-rose-700">{error}</p>}
      {notes && <div className="mb-3 whitespace-pre-wrap text-sm text-amber-800">{notes} <button className="btn btn-ghost btn-sm" onClick={() => setNotes(null)}>Dismiss</button></div>}
      <PipelinePanel course={folder} sources={sources} onError={setError} />
    </main>
  );
}

function CourseSources({ courseId, params }: { courseId: string; params: URLSearchParams }) {
  const fromIndex = useLocation().state?.fromSources === true;
  const folder = useLiveQuery(async () => ((await db.entities.get(courseId)) as FolderEntity | undefined) ?? null, [courseId]);
  const sources = useLiveQuery(() => courseSources(courseId), [courseId]);
  const tray = useLiveQuery(() => orphans(courseId), [courseId]);
  const [filter, setFilter] = useState<SourceState | "all">("all");
  const [query, setQuery] = useState("");
  // By kind of file, or by the folder it sits in on the Mac (usually its week).
  const [groupBy, setGroupBy] = useStoredState<"type" | "folder">("padsync.sources.group", "type");
  const [removing, setRemoving] = useState<SourceEntity | null>(null);
  // Sources ticked to process on their own (a week at a time), instead of everything new.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  // Problems from the course's last finished job, wherever you were when it finished (course-jobs.ts).
  const [notes, setNotes] = useCourseValue<string | null>(courseKeys(courseId).notes, null);
  // The file in the middle, remembered per course.
  const pipeline = useCourseJobs(courseId).find(j => j.kind !== "scan");
  const [receipt, setReceipt] = useState("");
  const [fileId, setFileId] = useStoredState<string | null>(`padsync.sources.file.${courseId}`, null);
  // Like the notebook: the files on the left, the chat and the study pages on the right.
  // Below the wide breakpoint, one active pane is tracked so left and right never both block each other.
  const wide = useWide();
  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);
  const [pickedPane, setPickedPane] = useState<{ courseId: string; pane: NarrowPane } | null>(() =>
    params.get("panel") === "pages" ? { courseId, pane: "panel" } : null,
  );
  const setNarrowPane = (pane: NarrowPane) => setPickedPane({ courseId, pane });
  // A notice's Review opens Study pages (?panel=pages); otherwise default follows setup/unprocessed state.
  const [pickedTab, setPickedTab] = useState<{ courseId: string; tab: SourcesTab } | null>(() =>
    params.get("panel") === "pages" ? { courseId, tab: "pages" } : null,
  );
  const setTab = (next: SourcesTab) => setPickedTab({ courseId, tab: next });
  const [host] = useLecternHost(!!folder?.data.course?.code);
  const [text, setText] = useState<PreviewText>(null);

  const file = sources?.find((s) => s.id === fileId) ?? null;
  const context = useRef({ sources: sources ?? [], file, text });
  useEffect(() => {
    context.current = { sources: sources ?? [], file, text };
  });
  const code = folder?.data.course?.code;
  const prepare: ContextHandle["prepare"] = useCallback(async () => {
    const c = context.current;
    const files = sourcesBundle({ course: code ?? "", sources: c.sources, file: c.file, text: c.text });
    files.push({path:"source/run.json", mime:"application/json", text:JSON.stringify({commandGuide, job:pipeline?.kind, progress:pipeline?.output, weeks:folder?.data.course?.weeks})});
    const bytes = files.reduce((n, f) => n + new TextEncoder().encode(f.text ?? "").length, 0);
    return {
      files,
      context: { scope: "sources", sectionIds: [], label: c.file ? `${c.file.data.name}${c.text ? "" : " (name only)"} + ${c.sources.length} files` : `${c.sources.length} course files`, bytes, tokens: Math.round(bytes / 4) },
      options: { allowEdits: false },
    };
  }, [code, pipeline, folder]);

  if (folder === undefined || !sources) return null;
  if (!folder || folder.deleted || folder.kind !== "folder")
    return <CourseIndex missing />;
  if (code && params.get("panel") === "workspace") return <PipelineWorkspace course={folder} sources={sources.filter(s => s.data.state !== "deleted")} />;
  const counts = Object.fromEntries((Object.keys(STATE) as SourceState[]).map((s) => [s, sources.filter((x) => x.data.state === s).length])) as Record<SourceState, number>;
  const term = query.trim().toLocaleLowerCase();
  const shown = sources.filter((s) => (filter === "all" || s.data.state === filter) && (!term || s.data.path.toLocaleLowerCase().includes(term)));
  const groups = groupBy === "type"
    ? CLASSES.map(({ key, label, icon }) => ({ key, label, icon, list: shown.filter((s) => s.data.class === key) }))
    : [...new Set(shown.map((s) => dirOf(s.data.path)))]
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((dir) => ({ key: dir || "/", label: dir || "Top level", icon: "folder" as IconName, list: shown.filter((s) => dirOf(s.data.path) === dir) }));
  const live = sources.filter((s) => s.data.state !== "deleted");
  const pickedLive = [...picked].filter((id) => live.some((s) => s.id === id));
  const conceptsCount = folder.data.course?.concepts?.length ?? 0;
  const tab = pickedTab?.courseId === courseId
    ? pickedTab.tab
    : defaultSourcesTab({ panelParam: params.get("panel"), conceptsCount, sources });
  const narrowPane = pickedPane?.courseId === courseId
    ? pickedPane.pane
    : initialNarrowPane({ hasCourse: !!code, hasFile: !!file, panelParam: params.get("panel") });
  const { showLeft, showRight } = visiblePanes({ wide, hasCourse: !!code, leftOpen, rightOpen, narrowPane });
  const openLeft = () => {
    if (wide) setLeftOpen(true);
    else setNarrowPane("files");
  };
  const closeLeft = () => {
    if (wide) setLeftOpen(false);
    else setNarrowPane("preview");
  };
  const openRight = () => {
    if (wide) setRightOpen(true);
    else setNarrowPane("panel");
  };
  const closeRight = () => {
    if (wide) setRightOpen(false);
    else setNarrowPane("preview");
  };
  const backLabel = fromIndex ? "Sources" : folder.data.name;
  const back = {
    to: fromIndex ? "/sources" : "/",
    "aria-label": `Back to ${backLabel}`,
    title: `Back to ${backLabel}`,
    onClick: fromIndex ? undefined : () => {
      try { sessionStorage.setItem(FOLDER_KEY, courseId); } catch {}
    },
  };
  const pick = (s: SourceEntity) => {
    setFileId(s.id);
    setText(null);
    if (!wide) setNarrowPane("preview");
  };
  const openPanel = (t: typeof tab) => {
    setTab(t);
    if (wide) setRightOpen(true);
    else setNarrowPane("panel");
  };
  const chip = (
    <div className="flex min-w-0 flex-1 items-center gap-2 px-1 text-xs text-slate-500">
      <Icon name="file" className="shrink-0" />
      <span className="truncate">{file ? `${file.data.name}${text ? ` · ${text.label.split(" (")[0]}` : ""}` : "No file open"} + {sources.length} course files</span>
    </div>
  );

  return (
    <div className="flex h-dvh flex-col bg-slate-50" data-sources-view>
      <div className="relative flex min-h-0 flex-1">
        {/* The files: what Update sources found in the course's folder on the Mac. */}
        {showLeft && (
          <aside aria-label="Files" className={`flex w-[min(20rem,100vw)] shrink-0 flex-col border-r border-slate-200 bg-[var(--rail)] ${wide ? "" : "max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-30 max-md:shadow-lift"}`}>
            <header className="flex items-center gap-1.5 border-b border-slate-100 px-2.5 py-2.5">
              <Link {...back} className="icon-btn h-9 w-9 shrink-0 text-lg pointer-coarse:h-11 pointer-coarse:w-11">
                <Icon name="back" />
              </Link>
              <div className="min-w-0 flex-1">
                <h1 className="truncate text-base font-semibold leading-5 text-slate-900" title={folder.data.name}>{folder.data.name}</h1>
                <p className="truncate text-xs text-slate-500">{code ? `${code} · ${live.length} file${live.length === 1 ? "" : "s"}` : "Sources"}</p>
              </div>
              <SyncBadge align="start" />
              <button className="icon-btn h-9 w-9 shrink-0 text-lg pointer-coarse:h-11 pointer-coarse:w-11" onClick={closeLeft} aria-label="Hide files" title="Hide files">
                <Icon name="sidebar" />
              </button>
            </header>
            <div className="space-y-3 border-b border-slate-100 p-3">
              {code ? <UpdateBar courseId={courseId} code={code} onError={setError} /> : <p className="text-xs text-slate-500">Make this folder a course to see its files.</p>}
              {!!live.length && <Progress counts={counts} total={live.length} />}
              <CourseOffline courseId={courseId} />
              <CoursePractice course={folder} />
              <StudyTools course={folder} />
              <CourseExports course={folder} />
              {code && <CodeLine folder={folder} code={code} />}
            </div>
            {!!sources.length && (
              <div className="space-y-2 border-b border-slate-100 px-3 py-2.5">
                <div className="flex items-center gap-2">
                  <label className="relative min-w-0 flex-1">
                    <span className="sr-only">Find a file</span>
                    <Icon name="search" className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a file…" className="field !min-h-8 !py-1 pl-8 text-sm" />
                  </label>
                  <div role="group" aria-label="Group by" className="segmented shrink-0">
                    <button aria-pressed={groupBy === "type"} onClick={() => setGroupBy("type")} title="Group by kind of file">Type</button>
                    <button aria-pressed={groupBy === "folder"} onClick={() => setGroupBy("folder")} title="Group by the folder on the Mac">Folder</button>
                  </div>
                </div>
                <div role="group" aria-label="Show" className="flex flex-wrap gap-1.5">
                  {(["all", ...Object.keys(STATE)] as (SourceState | "all")[]).map((st) => {
                    const n = st === "all" ? sources.length : counts[st];
                    if (st !== "all" && !n) return null;
                    return (
                      <button
                        key={st}
                        aria-pressed={filter === st}
                        onClick={() => setFilter(st)}
                        className="flex shrink-0 items-center gap-1.5 rounded-full border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-600 transition-colors hover:border-slate-300 hover:text-slate-900 aria-pressed:border-slate-900 aria-pressed:bg-slate-900 aria-pressed:text-white pointer-coarse:py-1.5"
                      >
                        {st !== "all" && <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${STATE[st][2]}`} />}
                        {st === "all" ? "All" : STATE[st][0]} <span className="tabular-nums opacity-60">{n}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            <div className="min-h-0 flex-1 overflow-y-auto pb-4">
              {code && !sources.length && (
                <p className="px-4 py-6 text-center text-xs text-slate-400">Scanned files appear here.</p>
              )}
              {!!sources.length && !shown.length && (
                <div className="p-6 text-center text-xs text-slate-500">
                  No files match.
                  <button className="btn btn-secondary btn-sm mx-auto mt-3 flex" onClick={() => { setQuery(""); setFilter("all"); }}>Clear filters</button>
                </div>
              )}
              {groups.map(({ key, label, icon, list }, i) => {
                if (!list.length) return null;
                return (
                  <section key={key} aria-labelledby={`grp-${i}`}>
                    <h2 id={`grp-${i}`} className="sticky top-0 z-10 flex items-center gap-1.5 bg-white/95 px-3 pb-1 pt-3 text-xs font-semibold uppercase tracking-wide text-slate-500 backdrop-blur">
                      <Icon name={icon} className="text-slate-400" />
                      <span className="truncate">{label}</span> <span className="tabular-nums font-medium text-slate-400">{list.length}</span>
                    </h2>
                    <ul>
                      {list.map((s) => (
                        <SourceRow
                          key={s.id}
                          source={s}
                          showDir={groupBy === "type"}
                          open={s.id === file?.id}
                          onOpen={() => pick(s)}
                          picked={picked.has(s.id)}
                          onPick={(on) => setPicked((old) => { const n = new Set(old); if (on) n.add(s.id); else n.delete(s.id); return n; })}
                        />
                      ))}
                    </ul>
                  </section>
                );
              })}
            </div>
            {/* Ticked files are processed on their own from Study pages. */}
            {!!pickedLive.length && (
              <div role="status" className="flex items-center gap-2 border-t border-slate-200 px-3 py-2.5 text-sm">
                <span className="min-w-0 flex-1 font-medium text-slate-800">{pickedLive.length} ticked</span>
                <button className="btn btn-ghost btn-sm" onClick={() => setPicked(new Set())}>Clear</button>
                {code && <button className="btn btn-primary btn-sm" onClick={() => openPanel("pages")}>Process…</button>}
              </div>
            )}
          </aside>
        )}

        {/* The file itself, read from the Mac. */}
        <main className="@container flex min-w-0 flex-1 flex-col">
          <div className="flex min-h-14 shrink-0 items-center gap-2 border-b border-slate-200 bg-white px-3 py-2">
            {!showLeft && (
              <>
                <Link {...back} className="btn btn-ghost btn-sm -ml-1 shrink-0 gap-1 px-2 text-slate-600 pointer-coarse:min-h-11">
                  <Icon name="back" className="text-lg" />
                  <span className="max-w-36 truncate @max-sm:sr-only">{backLabel}</span>
                </Link>
                <button className="icon-btn h-9 w-9 shrink-0 text-lg pointer-coarse:h-11 pointer-coarse:w-11" onClick={openLeft} aria-label="Show files" title="Show files">
                  <Icon name="sidebar" />
                </button>
              </>
            )}
            {file ? (
              <>
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-base text-slate-500 @max-sm:hidden"><Icon name={CLASS_ICON[file.data.class]} /></span>
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm font-semibold text-slate-900" title={file.data.path}>{file.data.name}</span>
                    <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${STATE[file.data.state][1]}`}>{STATE[file.data.state][0]}</span>
                  </span>
                  <span className="flex min-w-0 items-center gap-1 text-xs text-slate-500">
                    <span className="truncate">{[dirOf(file.data.path), size(file.data.size), file.data.processed && `processed ${new Date(file.data.processed.at).toLocaleDateString()}`, file.data.processed?.units !== undefined && `${file.data.processed.units} unit${file.data.processed.units === 1 ? "" : "s"}`, file.data.state === "failed" && file.data.error].filter(Boolean).join(" · ")}</span>
                    {file.data.processed && <ProcessedNote info={file.data.processed} />}
                  </span>
                </span>
                <label className="shrink-0 text-xs text-slate-500 @max-md:sr-only" title="Whose word this is when sources disagree: the lecturer's convention is used by default">
                  <span className="sr-only">Authority</span>
                  <select className="h-8 rounded-lg border border-slate-200 bg-white px-1 text-xs" value={file.data.authority ?? ""} aria-label="Authority"
                    onChange={(e) => void updateData<SourceData>(file.id, (d) => { const { authority: _old, ...rest } = d; void _old; return e.target.value ? { ...rest, authority: e.target.value as NonNullable<SourceData["authority"]> } : rest; })}>
                    <option value="">{`Auto: ${AUTHORITY_TAG[sourceAuthority(file.data)]}`}</option>
                    {(["lecturer", "course", "textbook", "external"] as const).map((a) => <option key={a} value={a}>{AUTHORITY_TAG[a]}</option>)}
                  </select>
                </label>
                {file.data.state !== "deleted" && (
                  <button className="btn btn-ghost btn-sm shrink-0" onClick={() => void markProcessed([file], file.data.state !== "processed")} title={file.data.state === "processed" ? "Mark as not processed" : "Mark as processed (until the pipeline does it)"}>
                    <Icon name={file.data.state === "processed" ? "x" : "check"} />
                    <span className="@max-lg:sr-only">{file.data.state === "processed" ? "Unmark" : "Mark processed"}</span>
                  </button>
                )}
                <button className="btn btn-ghost btn-sm shrink-0 !text-rose-700 hover:!bg-rose-50" onClick={() => setRemoving(file)} title="Remove from the course">
                  <Icon name="trash" /> <span className="@max-lg:sr-only">Remove…</span>
                </button>
              </>
            ) : (
              <span className="min-w-0 flex-1 truncate text-sm font-medium text-slate-700">{code ? "Preview" : folder.data.name}</span>
            )}
            {code && !showRight && (
              <button className="icon-btn h-9 w-9 shrink-0 text-lg pointer-coarse:h-11 pointer-coarse:w-11" onClick={openRight} aria-label="Show chat and study pages" title="Show chat and study pages">
                <Icon name="panel" />
              </button>
            )}
          </div>
          {(error || notes) && (
            <div role="alert" className="m-3 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">
              <Icon name="alert" className="mt-0.5 shrink-0" />
              <p className="min-w-0 flex-1 whitespace-pre-line">{[error, notes].filter(Boolean).join("\n")}</p>
              <button className="shrink-0 font-medium underline-offset-2 hover:underline" onClick={() => { setError(""); setNotes(null); }}>Dismiss</button>
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto" data-source-preview>
            {!code ? (
              <div className="mx-auto max-w-xl p-6"><CourseSetup folder={folder} /></div>
            ) : !file ? (
              <EmptyPreview
                code={code}
                counts={counts}
                total={live.length}
                conceptsCount={conceptsCount}
                showLeft={showLeft}
                showRight={showRight}
                onShow={(st) => {
                  setFilter(st);
                  setQuery("");
                  openLeft();
                }}
                onOpenFiles={openLeft}
                onOpenPages={() => openPanel("pages")}
              />
            ) : host.status === "ready" ? (
              <SourcePreview
                host={host.host}
                course={code}
                source={file}
                onText={setText}
                onOpenPath={(path) => {
                  const to = sources.find((s) => s.data.path === path && s.data.state !== "deleted");
                  if (to) pick(to);
                  return !!to;
                }}
              />
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center text-sm text-slate-500">
                <span className="flex h-11 w-11 items-center justify-center rounded-2xl bg-slate-100 text-lg text-slate-500"><Icon name={host.status === "loading" ? "refresh" : "wifiOff"} className={host.status === "loading" ? "animate-spin motion-reduce:animate-none" : ""} /></span>
                <p className="max-w-sm">{host.status === "loading" ? "Finding the Mac…" : host.status === "error" ? host.error : "The Mac's bridge isn't reachable, so its files can't be shown. Is it awake, with the bridge running?"}</p>
              </div>
            )}
          </div>
        </main>

        {/* The chat about the course's files, and what the pipeline makes of them. */}
        {showRight && code && (
          <aside aria-label="Course panel" className={`flex w-[min(26rem,40vw)] shrink-0 flex-col border-l border-slate-200 bg-white ${wide ? "" : "md:w-[min(26rem,46vw)] max-md:absolute max-md:inset-y-0 max-md:right-0 max-md:z-30 max-md:w-[min(26rem,100vw)] max-md:shadow-lift"}`}>
            <div className="flex shrink-0 items-center gap-2 border-b border-slate-200 px-3 py-2.5">
              <Link {...back} className="icon-btn hidden h-9 w-9 shrink-0 text-lg max-md:inline-flex pointer-coarse:h-11 pointer-coarse:w-11">
                <Icon name="back" />
              </Link>
              <div className="segmented min-w-0 flex-1" role="tablist" aria-label="Course panel">
                {(["chat", "pages", "orphans"] as const).map((t) => (
                  <button key={t} role="tab" aria-selected={tab === t} className="flex-1 justify-center whitespace-nowrap pointer-coarse:py-2" onClick={() => setTab(t)}>
                    {t === "chat" ? "Chat" : t === "pages" ? "Study pages" : "Orphans"}
                    {t === "pages" && !!pickedLive.length && <span className="rounded-full bg-brand-600 px-1.5 text-xs font-semibold tabular-nums text-on-accent">{pickedLive.length}</span>}
                    {t === "orphans" && !!tray?.length && <span className="rounded-full bg-amber-100 px-1.5 text-xs font-semibold tabular-nums text-amber-800">{tray.length}</span>}
                  </button>
                ))}
              </div>
              <button className="icon-btn h-9 w-9 shrink-0 text-lg pointer-coarse:h-11 pointer-coarse:w-11" onClick={closeRight} aria-label="Hide the panel" title="Hide the panel">
                <Icon name="x" />
              </button>
            </div>
            <div className={tab === "chat" ? "flex min-h-0 flex-1" : "hidden"}>
              <ChatPanel
                mode="drawing"
                visible={tab === "chat"}
                notebookId={`sources:${courseId}`}
                notebookTitle={`${folder.data.name} sources`}
                sections={[]}
                current={null}
                selection={null}
                sectionEl={() => undefined}
                ipad={null}
                source={{ chip: receipt ? <small>{receipt}</small> : chip, prepare, intro: CHAT_INTRO,
                  command: async message => {
                    if (!message.startsWith("/")) return false;
                    const current = pipeline && message.startsWith("/skip") ? await readWorkspace(pipeline.id) : null;
                    const handled = await pipelineCommand(message, {
                      weeks: folder.data.course?.concepts?.flatMap(c => c.week == null ? [] : [c.week]) ?? [],
                      skip: current?.control?.skip ?? [],
                      update: async patch => {
                        if (!pipeline) throw new Error("No active pipeline.");
                        await changeControls(pipeline.id,patch);
                      },
                      create: (n,instruction) => startPipeline(folder,"pages",{weeksToRender:[n], commentary:true, studio:{kind:`custom-${crypto.randomUUID()}`,instruction}}),
                      repair: week => startPipeline(folder,"pages",{weeksToRender:[week],commentary:true}),
                    });
                    if (handled) setReceipt(message + " · requested");
                    return handled;
                  },
                }}
              />
            </div>
            {tab === "pages" && (
              <div className="min-h-0 flex-1 overflow-y-auto p-3">
                <PipelinePanel course={folder} sources={sources} onError={setError} picked={pickedLive} onPicked={() => setPicked(new Set())} />
              </div>
            )}
            {tab === "orphans" && (
              <div className="min-h-0 flex-1 overflow-y-auto p-3">
                <p className="mb-3 text-sm text-slate-500">Sections left empty when their source was removed. Their ink is kept; put one back to see it in its notebook.</p>
                {!tray?.length && (
                  <div className="rounded-xl border border-dashed border-slate-200 px-4 py-8 text-center text-sm text-slate-400">
                    <Icon name="archive" className="mx-auto mb-2 text-lg" />
                    Nothing here.
                  </div>
                )}
                <ul className={tray?.length ? "divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white" : "hidden"}>
                  {tray?.map((o) => (
                    <li key={o.section.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5 text-sm">
                      <span className="min-w-0 flex-1">
                        <span className="block font-medium text-slate-800">{o.section.data.title ?? "Untitled section"}</span>
                        <span className="text-xs text-slate-500">
                          {o.notebookTitle} · from {o.section.data.orphaned!.sourceName} · {o.ink ? `${o.ink} piece${o.ink === 1 ? "" : "s"} of ink and text` : "no ink"}
                        </span>
                      </span>
                      <button className="btn btn-secondary btn-sm" onClick={() => void restoreOrphan(o.section)}>
                        Put back
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </aside>
        )}
      </div>

      {removing && <RemoveDialog source={removing} onClose={() => setRemoving(null)} />}
    </div>
  );
}

const CHAT_INTRO = {
  text: "Ask about this course's files: the one on screen goes with your message (the page you're on, for a PDF).",
  suggestions: ["What does this file cover?", "Which week is this for?", "Which files should I process first?"],
};

/** Room for the files, the file and the panel side by side; narrower, the side panels open over the file. */
function useWide() {
  const [wide, setWide] = useState(() => typeof window === "undefined" || window.matchMedia("(min-width: 1100px)").matches);
  useEffect(() => {
    const m = window.matchMedia("(min-width: 1100px)");
    const change = () => setWide(m.matches);
    m.addEventListener("change", change);
    return () => m.removeEventListener("change", change);
  }, []);
  return wide;
}

function SourceRow({ source: s, showDir, open, onOpen, picked, onPick }: { source: SourceEntity; showDir: boolean; open: boolean; onOpen(): void; picked: boolean; onPick(on: boolean): void }) {
  const [label, tone, dot] = STATE[s.data.state];
  const dir = showDir ? dirOf(s.data.path) : "";
  return (
    <li className={`relative flex items-center gap-2.5 px-3 py-1.5 text-sm transition-colors ${open ? "bg-brand-50" : picked ? "bg-slate-50" : "hover:bg-slate-50"}`} data-testid="source-row">
      {open && <span aria-hidden className="absolute inset-y-1.5 left-0 w-[3px] rounded-r-full bg-brand-600" />}
      {/* Padded on touch, so ticking several doesn't open the file beside it instead. */}
      <label className="-m-1 flex shrink-0 p-1 pointer-coarse:-m-2.5 pointer-coarse:p-2.5">
        <input type="checkbox" className="h-4 w-4" aria-label={`Pick ${s.data.name} to process`} disabled={s.data.state === "deleted"} checked={picked} onChange={(e) => onPick(e.target.checked)} />
      </label>
      <button className="min-w-0 flex-1 py-0.5 text-left" onClick={onOpen} aria-current={open ? "true" : undefined} title={s.data.path}>
        <span className={`block truncate ${open ? "font-medium text-brand-800" : s.data.state === "deleted" ? "text-slate-400 line-through" : "text-slate-800"}`}>{s.data.name}</span>
        <span className="flex min-w-0 items-center gap-1 text-xs text-slate-500">
          <Icon name={CLASS_ICON[s.data.class]} className="shrink-0 text-slate-400" />
          <span className="truncate">{[dir, size(s.data.size)].filter(Boolean).join(" · ")}</span>
        </span>
      </button>
      <span className={`flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-xs font-medium ${tone}`}>
        <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${dot}`} />{label}
      </span>
    </li>
  );
}

/** How far the course's files are through the pipeline, as one bar split by state. */
function Progress({ counts, total }: { counts: Record<SourceState, number>; total: number }) {
  const order: SourceState[] = ["processed", "changed", "new", "failed"];
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between text-xs">
        <span className="font-medium text-slate-700">{counts.processed} of {total} processed</span>
        <span className="tabular-nums text-slate-400">{Math.round((100 * counts.processed) / total)}%</span>
      </div>
      <div className="flex h-1.5 gap-px overflow-hidden rounded-full bg-slate-100" aria-hidden>
        {order.map((st) => counts[st] > 0 && <span key={st} className={STATE[st][2]} style={{ width: `${(100 * counts[st]) / total}%` }} />)}
      </div>
    </div>
  );
}

/** The middle pane before a file is picked: an ordered setup checklist while empty, or file counts once scanned. */
function EmptyPreview({
  code,
  counts,
  total,
  conceptsCount,
  showLeft,
  showRight,
  onShow,
  onOpenFiles,
  onOpenPages,
}: {
  code: string;
  counts: Record<SourceState, number>;
  total: number;
  conceptsCount: number;
  showLeft: boolean;
  showRight: boolean;
  onShow(st: SourceState): void;
  onOpenFiles(): void;
  onOpenPages(): void;
}) {
  const tiles: SourceState[] = ["new", "changed", "processed", "failed"];
  const unprocessed = counts.new + counts.changed + counts.failed;
  const steps = [
    {
      title: "Put files in the Mac folder",
      detail: <>Drop the syllabus, slides and readings into <code className="rounded bg-slate-100 px-1 text-xs">~/padSync/Courses/{code}/</code>.</>,
      done: total > 0,
    },
    {
      title: "Scan folder",
      detail: "Scan the folder so padSync lists every file.",
      done: total > 0,
      action: !showLeft && total === 0 ? { label: "Open Files", onClick: onOpenFiles } : undefined,
    },
    {
      title: "Propose concepts",
      detail: "Build and approve the concept tree from the syllabus in Study pages.",
      done: conceptsCount > 0,
      action: !showRight && total > 0 && conceptsCount === 0 ? { label: "Open Study pages", onClick: onOpenPages } : undefined,
    },
    {
      title: "Process",
      detail: "Turn new and changed files into weekly Overview and Reference notebooks.",
      done: counts.processed > 0 && unprocessed === 0,
      action: !showRight && conceptsCount > 0 && unprocessed > 0 ? { label: "Open Study pages", onClick: onOpenPages } : undefined,
    },
  ];
  const nextStep = steps.findIndex((s) => !s.done);

  if (!total) {
    return (
      <div className="flex min-h-full items-center justify-center p-6 sm:p-8">
        <div className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-6 shadow-card">
          <span className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-brand-50 text-lg text-brand-600"><Icon name="school" /></span>
          <h2 className="text-lg font-semibold text-slate-900">Set up {code}</h2>
          <p className="mt-1 text-sm text-slate-500">Follow these four steps to turn your course files into weekly study notebooks.</p>
          <ol className="mt-5 space-y-3" data-testid="sources-checklist">
            {steps.map((step, i) => (
              <li key={step.title} className="flex items-start gap-3">
                <span className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums ${step.done ? "bg-emerald-100 text-emerald-700" : i === nextStep ? "bg-brand-600 text-on-accent" : "bg-slate-100 text-slate-500"}`}>
                  {step.done ? <Icon name="tick" /> : i + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-slate-900">{step.title}</p>
                  <p className="text-xs text-slate-500">{step.detail}</p>
                </div>
                {step.action && (
                  <button type="button" onClick={step.action.onClick} className="btn btn-secondary btn-sm shrink-0">
                    {step.action.label}
                  </button>
                )}
              </li>
            ))}
          </ol>
          {!showRight && (
            <div className="mt-5 flex justify-end border-t border-slate-100 pt-4">
              <button type="button" onClick={onOpenPages} className="btn btn-secondary btn-sm">
                <Icon name="panel" /> Study pages
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-full items-center justify-center p-8">
      <div className="w-full max-w-md text-center">
        <span className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-50 text-2xl text-brand-600"><Icon name="file" /></span>
        <h2 className="text-lg font-semibold text-slate-900">Pick a file to read it here</h2>
        <p className="mt-1 text-sm text-slate-500">
          It&apos;s read straight from the Mac. Tick files to process only those from Study pages.
        </p>
        <ul className="mt-6 grid grid-cols-2 gap-2 @sm:grid-cols-4">
          {tiles.map((st) => (
            <li key={st}>
              <button
                disabled={!counts[st]}
                onClick={() => onShow(st)}
                title={`Show the ${STATE[st][0].toLowerCase()} files`}
                className="w-full rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-left transition-colors enabled:hover:border-slate-300 enabled:hover:bg-slate-50 disabled:opacity-60"
              >
                <span className="flex items-center gap-1.5 text-xs text-slate-500"><span aria-hidden className={`h-1.5 w-1.5 rounded-full ${STATE[st][2]}`} />{STATE[st][0]}</span>
                <span className="mt-0.5 block text-lg font-semibold tabular-nums text-slate-900">{counts[st]}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** The course folder's name on the Mac, set once per folder. */
function CourseSetup({ folder }: { folder: FolderEntity }) {
  const [code, setCode] = useState(() => suggestCode(folder.data.name));
  const ok = COURSE_RE.test(code.trim());
  return (
    <form
      className="rounded-2xl border border-slate-200 bg-white p-5 shadow-card"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) void putEntities([{ ...folder, data: { ...folder.data, course: { code: code.trim() } } }]);
      }}
    >
      <span className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-50 text-lg text-emerald-700"><Icon name="school" /></span>
      <h2 className="font-semibold text-slate-900">Make this folder a course</h2>
      <p className="mt-1 text-sm text-slate-500">
        Its files go in a folder of this name on the Mac: <code className="rounded bg-slate-100 px-1">~/padSync/Courses/{code.trim() || "…"}/</code>
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <input aria-label="Course code" value={code} onChange={(e) => setCode(e.target.value)} className="field w-48" />
        <button className="btn btn-primary" disabled={!ok}>Make it a course</button>
      </div>
      {!ok && <p className="mt-1 text-xs text-rose-700">Letters, digits, spaces and . _ - only.</p>}
    </form>
  );
}

function CodeLine({ folder, code }: { folder: FolderEntity; code: string }) {
  return (
    <div className="flex items-center gap-2 rounded-lg bg-slate-50 py-1 pl-2.5 pr-1 text-xs text-slate-500">
      <Icon name="folder" className="shrink-0 text-slate-400" />
      <code className="min-w-0 flex-1 truncate" title={`On the Mac in ~/padSync/Courses/${code}/`}>~/padSync/Courses/{code}/</code>
      <button
        className="icon-btn h-7 w-7 shrink-0 pointer-coarse:h-9 pointer-coarse:w-9"
        aria-label="Change the course folder's name"
        title="Change the course folder's name on the Mac"
        onClick={() => {
          const next = prompt("The course folder's name on the Mac", code)?.trim();
          if (next && COURSE_RE.test(next) && next !== code) void putEntities([{ ...folder, data: { ...folder.data, course: { ...folder.data.course, code: next } } }]);
        }}
      >
        <Icon name="edit" />
      </button>
    </div>
  );
}

/** Update sources: asks the Mac to scan the course folder. A course job: it goes on, and is saved, wherever you go. */
function UpdateBar({ courseId, code, onError }: { courseId: string; code: string; onError(e: string): void }) {
  const job = useCourseJobs(courseId).find((j) => j.kind === "scan");
  const [last] = useCourseValue<string | null>(courseKeys(courseId).scanLast, null);
  const line = job?.output?.split("\n").pop();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        className="btn btn-primary btn-sm flex-1"
        disabled={!!job}
        onClick={async () => {
          onError("");
          try {
            await startScan(courseId, code);
          } catch (e) {
            onError((e as Error).message);
          }
        }}
      >
        <Icon name="refresh" className={job ? "animate-spin motion-reduce:animate-none" : ""} /> Scan folder
      </button>
      {job && (
        <button className="btn btn-ghost btn-sm" onClick={() => void cancelCourseJob(job.id)}>
          Cancel
        </button>
      )}
      <span className={`min-w-0 flex-1 basis-full break-words text-xs ${job?.status === "away" ? "text-amber-700" : "text-slate-500"}`} role="status">
        {!job && (last ?? "Scans the course folder on the Mac for new, changed and removed files.")}
        {job?.status === "queued" && "Asking the Mac…"}
        {/* While it downloads from Canvas or Panopto, the output is its latest progress line. */}
        {job?.status === "running" && (line ?? "The Mac is scanning the course folder…")}
        {job?.status === "waiting" && "Waiting its turn on the Mac (this course's other job, or other courses')…"}
        {job?.status === "away" && "Waiting for the Mac. Is it awake, with an up-to-date bridge running?"}
      </span>
    </div>
  );
}

function RemoveDialog({ source, onClose }: { source: SourceEntity; onClose(): void }) {
  const [trace, setTrace] = useState<TraceItem[] | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void sourceTrace(source).then(setTrace);
  }, [source]);
  const byNotebook = useMemo(() => {
    const m = new Map<string, TraceItem[]>();
    for (const t of trace ?? []) m.set(t.notebookTitle, [...(m.get(t.notebookTitle) ?? []), t]);
    return [...m];
  }, [trace]);
  return (
    <Dialog
      title={`Remove ${source.data.name}?`}
      onClose={onClose}
      onSubmit={async () => {
        if (!trace || busy) return;
        setBusy(true);
        try {
          await removeSource(source);
          onClose();
        } finally {
          setBusy(false);
        }
      }}
    >
      {!trace ? (
        <p className="text-sm text-slate-500">Looking for what it fed…</p>
      ) : (
        <div className="space-y-3 text-sm" data-testid="source-trace">
          <p className="text-slate-700">{traceSummary(trace)}</p>
          {byNotebook.map(([title, items]) => (
            <div key={title}>
              <div className="font-medium text-slate-800">{title}</div>
              <ul className="ml-4 list-disc text-slate-600">
                {items.map((t) => (
                  <li key={t.sectionId}>
                    {t.sectionTitle}
                    {t.pieces ? ` · ${t.pieces} piece${t.pieces === 1 ? "" : "s"}` : " · listed as a source"}
                    {t.empties && <span className="text-amber-700"> · to the orphan tray</span>}
                  </li>
                ))}
              </ul>
            </div>
          ))}
          <p className="text-xs text-slate-500">The file on the Mac stays; the next Scan folder finds it again unless you move it out of the course folder.</p>
        </div>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary bg-rose-600" disabled={!trace || busy} data-autofocus>
          Remove
        </button>
      </div>
    </Dialog>
  );
}

/**
 * What the check against the file took out of a processed source (docs/course-generation-plan.md 1.3): quotes the
 * AI gave that weren't in the file as given, maths pages shown as pictures, OCR'd and skipped
 * pages. Opens over the page; nothing here changes the source.
 */
export function ProcessedNote({ info }: { info: ProcessedInfo }) {
  const notes = [
    info.droppedCount ? `${info.droppedCount} quote${info.droppedCount === 1 ? "" : "s"} didn't match` : "",
    info.mathsPictures?.length ? `${info.mathsPictures.length} maths page${info.mathsPictures.length === 1 ? "" : "s"} as pictures` : "",
    info.ocrPages ? `${info.ocrPages} page${info.ocrPages === 1 ? "" : "s"} by OCR` : "",
    info.skippedPages ? `${info.skippedPages} unrelated page${info.skippedPages === 1 ? "" : "s"} skipped` : "",
  ].filter(Boolean);
  if (!notes.length) return null;
  return (
    <details className="relative shrink-0" data-processed-note>
      <summary className="cursor-pointer list-none rounded-md px-1 text-amber-800 hover:bg-amber-50">· {notes.join(" · ")}</summary>
      <div className="absolute left-0 top-6 z-20 w-80 max-w-[80vw] space-y-2 rounded-xl border border-slate-200 bg-white p-3 text-xs text-slate-600 shadow-lg">
        {!!info.dropped?.length && (
          <div>
            <p className="font-medium text-slate-800">Left out by the check against the file</p>
            <p className="mb-1 text-slate-500">Each quote the AI picked must be in the file word for word; these weren&apos;t, so they&apos;re not on any page.</p>
            <ul className="max-h-48 list-disc space-y-0.5 overflow-y-auto pl-4">
              {info.dropped.map((d, i) => <li key={i} className="break-words">{d}</li>)}
              {info.droppedCount! > info.dropped.length && <li>…and {info.droppedCount! - info.dropped.length} more</li>}
            </ul>
          </div>
        )}
        {!!info.mathsPictures?.length && <p>Pages {info.mathsPictures.join(", ")}: two readings of the maths didn&apos;t agree, so the pages show as pictures rather than risk a wrong sign.</p>}
        {!!info.ocrPages && <p>{info.ocrPages} scanned page{info.ocrPages === 1 ? " was" : "s were"} read by OCR; quotes from {info.ocrPages === 1 ? "it" : "them"} may have OCR errors.</p>}
        {!!info.skippedPages && <p>{info.skippedPages} textbook page{info.skippedPages === 1 ? " was" : "s were"} mapped as unrelated to the course and not read.</p>}
      </div>
    </details>
  );
}

/** A direct route to each course's files, including nested courses. */
function CourseIndex({ missing }: { missing: boolean }) {
  const navigate = useNavigate();
  const folders = useLiveQuery(listFolders, []);
  const toLibrary = (folderId = "", create?: "course" | "folder") => {
    try { sessionStorage.setItem(FOLDER_KEY, folderId); } catch { /* the Library opens at the top */ }
    navigate("/", { state: create ? { create } : null });
  };
  const courses = folders?.filter((f) => !!f.data.course?.code).sort((a, b) => a.data.name.localeCompare(b.data.name));
  return (
    <div className="md:flex">
      <aside className="hidden md:sticky md:top-0 md:block md:h-screen md:w-60 md:shrink-0 lg:w-64">
        <LibrarySidebar
          sources
          folders={folders ?? []}
          path={[]}
          shelf={false}
          busyCourses={new Set()}
          sync
          dropTarget={null}
          onOpen={toLibrary}
          onNewCourse={() => toLibrary("", "course")}
          onNewFolder={() => toLibrary("", "folder")}
        />
      </aside>
      <main className="min-w-0 flex-1 px-5 py-8 sm:px-8">
        <div className="mx-auto max-w-6xl">
          <Link to="/" className="btn btn-ghost mb-4 md:hidden"><Icon name="back" />Library</Link>
          <header className="mb-6 flex items-center justify-between gap-2">
            <h1 className="workspace-title">Sources</h1>
            <button className="btn btn-primary" onClick={() => toLibrary("", "course")}><Icon name="plus" />New course</button>
          </header>
          {missing && <p role="status" className="mb-4 text-sm text-slate-600">This course isn't here.</p>}
          {courses?.length === 0 && <EmptyLine className="mt-16" title="No courses yet" message="Create a course to bring in files from your Mac." />}
          <ul className="grid gap-4 lg:grid-cols-2 xl:grid-cols-3">
            {courses?.map((course) => (
              <li key={course.id}>
                <Link to={sourcesHref(course.id)} state={{ fromSources: true }} className="card flex items-center gap-3 p-4 hover:shadow-lift">
                  <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-brand-50 text-xl text-brand-700"><Icon name="school" /></span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-semibold">{course.data.name}</span>
                    <span className="block truncate text-sm text-slate-500">{course.data.course?.code}</span>
                  </span>
                  <Icon name="chevronRight" className="text-slate-500" />
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </main>
    </div>
  );
}
