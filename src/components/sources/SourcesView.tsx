import { HandwritingReview } from "./HandwritingReview";
import { CourseWarnings } from "./CourseWarnings";
import { useLiveQuery } from "dexie-react-hooks";
import { EmptyLine } from "../Quiet";
import { FOLDER_KEY, LibrarySidebar } from "../LibraryNav";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router";
import "@/lib/rich-styles";
import { useEffect, useMemo, useState } from "react";
import { db } from "@/lib/db";
import { useStoredState } from "@/lib/hooks";
import {
  COURSE_RE,
  courseSources,
  markProcessed, setFileUse,
  orphans,
  removeSource,
  restoreOrphan,
  sourceTrace,
  suggestCode,
  traceSummary,
  type TraceItem,
} from "@/lib/sources";
import { listFolders, putEntities } from "@/lib/store";
import type { FolderEntity, ProcessedInfo, SourceClass, SourceEntity } from "@/lib/types";
import { Dialog } from "../Dialog";
import { Icon, type IconName } from "../Icons";
import { SyncBadge } from "../SyncBadge";
import { PipelineWorkspace } from "./PipelineWorkspace";
import { allOutputs, runOutputs } from "../../../bridge/course-workflow";
import { useSourceSelection } from "./SourceInspection";
import { PipelinePanel } from "./PipelinePanel";
import { initialNarrowPane, visiblePanes, type NarrowPane } from "./layout";

import { cancelCourseJob, courseKeys, processFilesNow, startScan, useCourseJobs, useCourseValue } from "@/lib/course-jobs";

import { CourseOffline } from "./CourseOffline";
import { AUTHORITY_TAG, sourceAuthority } from "@/lib/evidence-check";
import { isTextbook, fileUse, sourceStatus, type FileUse, type SourceStatus } from "@/lib/supplementary";
import { updateData } from "@/lib/store";
import type { SourceData } from "@/lib/types";
import { CoursePractice } from "./CoursePractice";
import { StudyTools } from "./StudyTools";
import { CourseExports } from "./CourseExports";

// The file rail, course controls and live run share one selection and one chat.
const CLASSES: { key: SourceClass; label: string; icon: IconName }[] = [
  { key: "admin", label: "Admin", icon: "clock" },
  { key: "video", label: "Video", icon: "video" },
  { key: "readable", label: "Readable", icon: "book" },
  { key: "problem", label: "Problems", icon: "target" },
  { key: "interactive", label: "Interactive", icon: "pointer" },
];
const CLASS_ICON = Object.fromEntries(CLASSES.map((c) => [c.key, c.icon])) as Record<SourceClass, IconName>;

/** Label, pill tone, and the dot and bar colour for each state. */
const STATE: Record<SourceStatus, [string, string, string]> = {
  new: ["New", "bg-sky-50 text-sky-700", "bg-sky-500"],
  changed: ["Changed", "bg-amber-50 text-amber-800", "bg-amber-500"],
  processed: ["Processed", "bg-emerald-50 text-emerald-700", "bg-emerald-500"],
  failed: ["Failed", "bg-rose-50 text-rose-700", "bg-rose-500"],
  supplementary: ["Supplementary", "bg-slate-100 text-slate-600", "bg-slate-400"],
  deleted: ["Gone", "bg-slate-100 text-slate-500", "bg-slate-400"],
};

const dirOf = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const size = (n: number) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : n < 1e9 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e9).toFixed(2)} GB`);

export default function SourcesView() {
  const [params] = useSearchParams();
  const courseId = params.get("course");
  // Sources belong to a course, and the Library lists the courses.
  return courseId ? <CourseSources key={courseId} courseId={courseId} params={params} /> : <Navigate to="/" replace />;
}

function noMatches(s: SourceEntity) {
  return s.data.state === "processed" && s.data.class !== "admin" && s.data.processed?.units === 0 && sourceStatus(s.data) !== "supplementary";
}

function CourseSources({ courseId, params }: { courseId: string; params: URLSearchParams }) {
  const folder = useLiveQuery(async () => ((await db.entities.get(courseId)) as FolderEntity | undefined) ?? null, [courseId]);
  const sources = useLiveQuery(() => courseSources(courseId), [courseId]);
  const tray = useLiveQuery(() => orphans(courseId), [courseId]);
  const jobs = useCourseJobs(courseId);
  const [starting, setStarting] = useState(false);
  const processingFiles = jobs.some(j => j.kind === "process" && j.status === "running");
  const [filter, setFilter] = useState<SourceStatus | "all">("all");
  const [query, setQuery] = useState("");
  // By kind of file, or by the folder it sits in on the Mac (usually its week).
  const [groupBy, setGroupBy] = useStoredState<"type" | "folder">("padsync.sources.group", "type");
  const [removing, setRemoving] = useState<SourceEntity | null>(null);
  // Undefined follows the pending files. An empty set is a deliberate "read nothing".
  const [picked, setPicked] = useState<Set<string>>();
  const [chosenOutputs, setOutputs] = useState<typeof allOutputs>();
  const review = useSourceSelection(courseId, folder, sources, picked);
  const outputs = chosenOutputs ?? { ...allOutputs, practice: review?.processing.commentary ?? true };
  const resetRun = () => { setPicked(undefined); setOutputs(undefined); };
  const [error, setError] = useState("");
  // Problems from the course's last finished job, wherever you were when it finished (course-jobs.ts).
  const [notes, setNotes] = useCourseValue<string | null>(courseKeys(courseId).notes, null);
  const [fileId, setFileId] = useStoredState<string | null>(`padsync.sources.file.${courseId}`, null);
  // Like the notebook: the files on the left, the chat and the study pages on the right.
  // Below the wide breakpoint, one active pane is tracked so left and right never both block each other.
  const wide = useWide();
  const [leftOpen, setLeftOpen] = useState(true);
  const panel = params.get("panel");
  const setup = panel === "pages" || panel === "materials";
  const [rightOpen, setRightOpen] = useState(setup);
  const [pane, setPane] = useState<NarrowPane>();
  const [tab, setTab] = useState(setup ? "Study pages" : "Inspector");
  // Come here to practise a gap (the Study tab): the tools show what's being asked for.
  const [forGap] = useState(params.has("gap"));
  const [fileSelection, selectFile] = useState(0);
  const [following, follow] = useState("");
  const code = folder?.data.course?.code;
  const file = sources?.find((s) => s.id === (fileId || following));

  if (folder === undefined || !sources) return null;
  if (!folder || folder.deleted || folder.kind !== "folder")
    return <MissingCourse />;

  const counts = Object.fromEntries((Object.keys(STATE) as SourceStatus[]).map((s) => [s, sources.filter((x) => sourceStatus(x.data) === s).length])) as Record<SourceStatus, number>;
  const term = query.trim().toLocaleLowerCase();
  const shown = sources.filter((s) => (filter === "all" || sourceStatus(s.data) === filter) && (!term || s.data.path.toLocaleLowerCase().includes(term)));
  const groups = groupBy === "type"
    ? CLASSES.map(({ key, label, icon }) => ({ key, label, icon, list: shown.filter((s) => s.data.class === key) }))
    : [...new Set(shown.map((s) => dirOf(s.data.path)))]
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map((dir) => ({ key: dir || "/", label: dir || "Top level", icon: "folder" as IconName, list: shown.filter((s) => dirOf(s.data.path) === dir) }));
  const live = sources.filter((s) => s.data.state !== "deleted");
  const pickedLive = review?.ids ?? [];
  const rereads = live.filter(s => picked?.has(s.id) && s.data.state === "processed");
  const narrowPane = pane ?? (setup ? "panel" : panel === "workspace" ? "preview" :
    initialNarrowPane({ hasCourse: !!code, hasFile: !!fileId, panelParam: panel }));
  const { showLeft, showRight } = visiblePanes({ wide, hasCourse: !!code, leftOpen, rightOpen, narrowPane });
  const planning = showRight && tab === "Study pages";
  const checked = planning && review ? new Set(review.files.map(s => s.id)) : picked;
  const openLeft = () => wide ? setLeftOpen(true) : setPane("files");
  const closeLeft = () => wide ? setLeftOpen(false) : setPane("preview");
  const toggleRight = (open: boolean) => wide ? setRightOpen(open) : setPane(open ? "panel" : "preview");
  const processing = () => { setTab("Study pages"); toggleRight(true); };
  const canProcess = !!folder.data.course?.concepts?.length;
  const processNow = async (files: SourceEntity[]) => {
    if (!canProcess) return processing();
    setStarting(true);
    setError("");
    try {
      const requested = runOutputs(outputs);
      await processFilesNow(folder, Object.fromEntries(files.map(s=>[s.id,s.data.fingerprint])), undefined, requested, { addWeekTopics: true });
      setOutputs(undefined);
      setPicked(current => {
        const rest = [...(current ?? [])].filter(id => !files.some(s => s.id === id));
        return rest.length ? new Set(rest) : undefined;
      });
      processing();
    } catch (e) {
      setError((e as Error).message);
      processing();
    } finally { setStarting(false); }
  };
  const backLabel = folder.data.name;
  const back = {
    to: "/",
    "aria-label": `Back to ${backLabel}`,
    title: `Back to ${backLabel}`,
    onClick: () => {
      try { sessionStorage.setItem(FOLDER_KEY, courseId); } catch {}
    },
  };
  const pick = (s: SourceEntity) => {
    setFileId(s.id);
    selectFile((n) => n + 1);
    if (!wide) setPane("preview");
  };
  const orphansPanel = (
    <div className="touch-tools min-h-0 flex-1 overflow-y-auto p-3">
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
  );

  return (
    <div className="flex h-dvh flex-col bg-slate-50" data-sources-view>
      <div className="relative flex min-h-0 flex-1">
        {/* The files: what Update sources found in the course's folder on the Mac. */}
        {showLeft && (
          <aside aria-label="Files" className={`touch-tools flex w-[min(20rem,100vw)] shrink-0 flex-col border-r border-slate-200 bg-[var(--rail)] ${wide ? "" : "max-md:absolute max-md:inset-y-0 max-md:left-0 max-md:z-30 max-md:shadow-lift"}`}>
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
            {/* With the study tools open this scrolls, so the files below keep some room. */}
            <div className="min-h-0 space-y-3 overflow-y-auto border-b border-slate-100 p-3">
              {code ? <UpdateBar courseId={courseId} code={code} onError={setError} /> : <p className="text-xs text-slate-500">Make this folder a course to see its files.</p>}
              {live.length > counts.supplementary && <Progress counts={counts} total={live.length - counts.supplementary} />}
              {live.some(noMatches) && !processingFiles && (
                <p className="text-xs text-amber-800">“No matches” means the previous run found no material. Use Reprocess to try again with the current topics.</p>
              )}
              {processingFiles && <p className="text-xs text-slate-500">Saved file results update when this run is applied.</p>}
              {!!counts.failed && !processingFiles && (
                <button className="btn btn-secondary btn-sm" disabled={starting || !!jobs.length}
                  onClick={() => void processNow(live.filter(s => sourceStatus(s.data) === "failed"))}>Retry failed files ({counts.failed})</button>
              )}
              <CourseOffline courseId={courseId} />
              <HandwritingReview folder={folder} />
              <details open={forGap}>
                <summary className="cursor-pointer text-sm font-medium text-slate-700">Study tools & exports</summary>
                <div className="mt-2 space-y-3">
                  <CoursePractice course={folder} />
                  <StudyTools course={folder} />
                  <CourseExports course={folder} />
                </div>
              </details>
              {code && <CodeLine folder={folder} code={code} />}
            </div>
            {!!sources.length && (
              <div className="space-y-2 border-b border-slate-100 px-3 py-2.5">
                <div className="flex items-center gap-2">
                  <label className="relative min-w-0 flex-1">
                    <span className="sr-only">Find a file</span>
                    <Icon name="search" className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a file…" className="field !min-h-8 !py-1 pl-8 text-sm pointer-coarse:!min-h-11" />
                  </label>
                  <div role="group" aria-label="Group by" className="segmented shrink-0">
                    <button aria-pressed={groupBy === "type"} onClick={() => setGroupBy("type")} title="Group by kind of file">Type</button>
                    <button aria-pressed={groupBy === "folder"} onClick={() => setGroupBy("folder")} title="Group by the folder on the Mac">Folder</button>
                  </div>
                </div>
                <div role="group" aria-label="Show" className="flex flex-wrap gap-1.5">
                  {(["all", ...Object.keys(STATE)] as (SourceStatus | "all")[]).map((st) => {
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
                        {st === "all" ? "All" : processingFiles && st === "failed" ? "Previously failed" : STATE[st][0]} <span className="tabular-nums opacity-60">{n}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            <div className="min-h-40 flex-1 overflow-y-auto pb-4">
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
                          picked={!!checked?.has(s.id)}
                          onPick={(on) => { const n = new Set(checked); if (on) n.add(s.id); else n.delete(s.id); setPicked(n); }}
                        />
                      ))}
                    </ul>
                  </section>
                );
              })}
            </div>
            {!planning && !!pickedLive.length && (
              <div role="status" className="flex items-center gap-2 border-t border-slate-200 px-3 py-2.5 text-sm">
                <span className="min-w-0 flex-1 font-medium text-slate-800">{pickedLive.length} ticked</span>
                <button className="btn btn-ghost btn-sm" onClick={() => setPicked(undefined)}>Clear</button>
                {code && <button className="btn btn-primary btn-sm" disabled={starting || !!jobs.length}
                  onClick={() => void processNow(live.filter(s=>picked?.has(s.id)))}>{!canProcess ? "Set up topics…" : rereads.length === pickedLive.length ? "Reprocess" : "Process"}</button>}
              </div>
            )}
          </aside>
        )}

        {/* The file itself, read from the Mac. */}
        <main className="@container flex min-w-0 flex-1 flex-col">
          <div className="touch-tools flex min-h-14 shrink-0 items-center gap-2 border-b border-slate-200 bg-white px-3 py-2">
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
                    <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${STATE[sourceStatus(file.data)][1]}`}>{noMatches(file) ? "No matches" : isTextbook(file.data) ? "Textbook" : STATE[sourceStatus(file.data)][0]}</span>
                  </span>
                  <span className="flex min-w-0 items-center gap-1 text-xs text-slate-500">
                    <span className="truncate">{[dirOf(file.data.path), size(file.data.size), file.data.processed && `processed ${new Date(file.data.processed.at).toLocaleDateString()}`, isTextbook(file.data) ? "textbook, on every week it covers" : file.data.processed?.units !== undefined && `${file.data.processed.units} unit${file.data.processed.units === 1 ? "" : "s"}`, file.data.state === "failed" && file.data.error].filter(Boolean).join(" · ")}</span>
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
                {code && file.data.state !== "deleted" && (
                  <label className="shrink-0 text-xs text-slate-500" title="Lessons: processed for its week. Textbook: parts of it join every week they match, with nothing to process. Supplementary: only kept with the course.">
                    <span className="sr-only">Used for</span>
                    <select className="h-8 rounded-lg border border-slate-200 bg-white px-1 text-xs" value={fileUse(file.data)} aria-label="Used for"
                      onChange={(e) => { void setFileUse(file, e.target.value as FileUse); setPicked((p) => p && new Set([...p].filter((id) => id !== file.id))); }}>
                      <option value="lessons">Lessons</option>
                      {/\.pdf$/i.test(file.data.path) && <option value="textbook">Textbook</option>}
                      <option value="supplementary">Supplementary</option>
                    </select>
                  </label>
                )}
                {code && file.data.state !== "deleted" && sourceStatus(file.data) !== "supplementary" && (
                  <button className="btn btn-secondary btn-sm shrink-0" disabled={starting || !!jobs.length}
                    title={!canProcess ? "Set up topics" : file.data.state === "processed" ? "Reprocess this file" : "Process this file"}
                    onClick={() => void processNow([file])}>
                    <Icon name="refresh" /><span className="@max-lg:sr-only">{!canProcess ? "Set up topics…" : file.data.state === "processed" ? "Reprocess" : "Process"}</span>
                  </button>
                )}
                {file.data.state !== "deleted" && sourceStatus(file.data) !== "supplementary" && (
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
            {code && (
              <button className="btn btn-secondary btn-sm shrink-0" onClick={processing} aria-pressed={showRight && tab === "Study pages"}>
                <Icon name="panel" /> Study pages{pickedLive.length ? " (" + pickedLive.length + ")" : ""}
              </button>
            )}
          </div>
          {(error || notes) && (
            <div className="m-3 flex max-h-64 items-start justify-between gap-2 overflow-auto rounded-xl border border-slate-200 bg-white p-3 text-sm">
              <CourseWarnings lines={[error, ...(notes?.split("\n") ?? [])]} />
              <button className="shrink-0 font-medium underline-offset-2 hover:underline pointer-coarse:min-h-11" onClick={() => { setError(""); setNotes(null); }}>Dismiss</button>
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto" data-source-preview>
            {!code ? (
              <div className="mx-auto max-w-xl p-6"><CourseSetup folder={folder} /></div>
            ) : (
              <PipelineWorkspace
                course={folder}
                sources={live}
                fileId={fileId ?? ""}
                setFile={setFileId}
                fileSelection={fileSelection}
                follow={follow}
                right={showRight}
                toggleRight={toggleRight}
                tab={tab}
                setTab={setTab}
                processing={processing}
                runCount={review?.files.length ?? 0}
                orphansPanel={orphansPanel}
                orphanCount={tray?.length ?? 0}
                studyPanel={
                  <div className="touch-tools min-h-0 flex-1 overflow-y-auto p-3">
                    {review && <PipelinePanel course={folder} sources={sources} onError={setError} review={review}
                      outputs={outputs} change={setOutputs} pick={setPicked} onPicked={resetRun} />}
                  </div>
                }
              />
            )}
          </div>
        </main>
      </div>

      {removing && <RemoveDialog source={removing} onClose={() => setRemoving(null)} />}
    </div>
  );
}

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
  const [label, tone, dot] = noMatches(s) ? ["No matches", "bg-amber-50 text-amber-800", "bg-amber-500"] : [isTextbook(s.data) ? "Textbook" : STATE[sourceStatus(s.data)][0], ...STATE[sourceStatus(s.data)].slice(1)];
  const dir = showDir ? dirOf(s.data.path) : "";
  return (
    <li className={`relative flex items-center gap-2.5 px-3 py-1.5 text-sm transition-colors ${open ? "bg-brand-50" : picked ? "bg-slate-50" : "hover:bg-slate-50"}`} data-testid="source-row">
      {open && <span aria-hidden className="absolute inset-y-1.5 left-0 w-[3px] rounded-r-full bg-brand-600" />}
      {/* Padded on touch, so ticking several doesn't open the file beside it instead. */}
      <label className="-m-1 flex shrink-0 p-1 pointer-coarse:-my-3.5 pointer-coarse:-ml-3 pointer-coarse:-mr-2.5 pointer-coarse:py-3.5 pointer-coarse:pl-3 pointer-coarse:pr-4">
        <input type="checkbox" className="h-4 w-4" aria-label={`Pick ${s.data.name} to process`} disabled={s.data.state === "deleted" || sourceStatus(s.data) === "supplementary"} checked={picked} onChange={(e) => onPick(e.target.checked)} />
      </label>
      <button className="min-w-0 flex-1 py-0.5 text-left pointer-coarse:min-h-11" onClick={onOpen} aria-current={open ? "true" : undefined} title={s.data.path}>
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
function Progress({ counts, total }: { counts: Record<SourceStatus, number>; total: number }) {
  const order: SourceStatus[] = ["processed", "changed", "new", "failed"];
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
        {job?.status === "away" && "Waiting for your Mac. Check that it's awake and has the latest padSync."}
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
 * What the check against the file took out of a processed source (course generation plan 1.3): quotes the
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
      <summary className="cursor-pointer list-none rounded-md px-1 text-amber-800 hover:bg-amber-50 pointer-coarse:-my-3.5">· {notes.join(" · ")}</summary>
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

/** A link to a course that was deleted, or that hasn't reached this device. */
function MissingCourse() {
  const navigate = useNavigate();
  const folders = useLiveQuery(listFolders, []);
  const toLibrary = (folderId = "", create?: "course" | "folder") => {
    try { sessionStorage.setItem(FOLDER_KEY, folderId); } catch { /* the Library opens at the top */ }
    navigate("/", { state: create ? { create } : null });
  };
  return (
    <div className="md:flex">
      <aside className="hidden md:sticky md:top-0 md:block md:h-screen md:w-60 md:shrink-0 lg:w-64">
        <LibrarySidebar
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
        <EmptyLine className="mt-16" title="This course isn't here" message="It may have been deleted, or not synced to this device yet."
          action={<button type="button" className="btn btn-primary" onClick={() => toLibrary()}>Back to Library</button>} />
      </main>
    </div>
  );
}
