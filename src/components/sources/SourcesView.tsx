"use client";

import { useLiveQuery } from "dexie-react-hooks";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { db } from "@/lib/db";
import { useStoredState } from "@/lib/hooks";
import {
  COURSE_RE,
  courseSources,
  downloadSummary,
  getScanJob,
  markProcessed,
  orphans,
  parseScan,
  removeSource,
  requestScan,
  restoreOrphan,
  saveScan,
  sourceTrace,
  suggestCode,
  summary,
  traceSummary,
  type TraceItem,
} from "@/lib/sources";
import { putEntities } from "@/lib/store";
import type { FolderEntity, SourceClass, SourceEntity, SourceState } from "@/lib/types";
import { Dialog } from "../Dialog";
import { Icon } from "../Icons";
import { SyncBadge } from "../SyncBadge";
import { PipelinePanel } from "./PipelinePanel";
import { SourcePreview, type PreviewText } from "./SourcePreview";
import { ChatPanel } from "../chat/ChatPanel";
import type { ContextHandle } from "../chat/ContextPicker";
import { useLecternHost } from "@/lib/lectern";
import { sourcesBundle } from "@/lib/source-files";

// A course's sources (docs/sources.md), laid out like a notebook: the files Update sources found in
// the course's folder on the Mac on the left (their state, ticks to process), the one picked in the
// middle, read from the Mac (SourcePreview), and on the right a chat about the files, the study
// pages the pipeline makes from them, and the orphan tray. Removing a file shows what it fed first.

const CLASSES: { key: SourceClass; label: string }[] = [
  { key: "admin", label: "Admin" },
  { key: "video", label: "Video" },
  { key: "readable", label: "Readable" },
  { key: "problem", label: "Problems" },
  { key: "interactive", label: "Interactive" },
];

const STATE: Record<SourceState, [string, string]> = {
  new: ["New", "bg-sky-50 text-sky-700"],
  changed: ["Changed", "bg-amber-50 text-amber-800"],
  processed: ["Processed", "bg-emerald-50 text-emerald-700"],
  failed: ["Failed", "bg-rose-50 text-rose-700"],
  deleted: ["Gone", "bg-slate-100 text-slate-500"],
};

/** A queued scan nobody has taken after this long: the Mac is asleep, or its bridge is too old. */
const AWAY_MS = 15_000;

const size = (n: number) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : n < 1e9 ? `${(n / 1e6).toFixed(1)} MB` : `${(n / 1e9).toFixed(2)} GB`);

export default function SourcesView() {
  const courseId = useSearchParams().get("course") ?? "";
  const folder = useLiveQuery(async () => ((await db.entities.get(courseId)) as FolderEntity | undefined) ?? null, [courseId]);
  const sources = useLiveQuery(() => courseSources(courseId), [courseId]);
  const tray = useLiveQuery(() => orphans(courseId), [courseId]);
  const [filter, setFilter] = useState<SourceState | "all">("all");
  const [removing, setRemoving] = useState<SourceEntity | null>(null);
  // Sources ticked to process on their own (a week at a time), instead of everything new.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  // The file in the middle, remembered per course.
  const [fileId, setFileId] = useStoredState<string | null>(`padsync.sources.file.${courseId}`, null);
  // Like the notebook: the files on the left, the chat and the study pages on the right.
  const wide = useWide();
  const [leftOpen, setLeftOpen] = useState(true);
  const [rightOpen, setRightOpen] = useState(true);
  const [tab, setTab] = useState<"chat" | "pages" | "orphans">("chat");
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
    const bytes = files.reduce((n, f) => n + new TextEncoder().encode(f.text ?? "").length, 0);
    return {
      files,
      context: { scope: "sources", sectionIds: [], label: c.file ? `${c.file.data.name}${c.text ? "" : " (name only)"} + ${c.sources.length} files` : `${c.sources.length} course files`, bytes, tokens: Math.round(bytes / 4) },
      options: { allowEdits: false },
    };
  }, [code]);

  if (folder === undefined || !sources) return null;
  if (!folder || folder.deleted || folder.kind !== "folder")
    return (
      <p className="p-8 text-sm text-slate-600">
        This folder isn&apos;t here. <Link href="/" className="text-brand-700 underline">Back to the library</Link>
      </p>
    );
  const counts = Object.fromEntries((Object.keys(STATE) as SourceState[]).map((s) => [s, sources.filter((x) => x.data.state === s).length])) as Record<SourceState, number>;
  const shown = filter === "all" ? sources : sources.filter((s) => s.data.state === filter);
  const showLeft = leftOpen && (wide || !rightOpen);
  const showRight = rightOpen && !!code && (wide || !leftOpen);
  const pick = (s: SourceEntity) => {
    setFileId(s.id);
    setText(null);
    if (!wide) setLeftOpen(false);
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
          <aside aria-label="Files" className={`flex w-80 shrink-0 flex-col border-r border-slate-200 bg-white ${wide ? "" : "absolute inset-y-0 left-0 z-30 shadow-lift"}`}>
            <header className="flex items-center gap-2 border-b border-slate-100 px-3 py-2.5">
              <Link href="/" className="icon-btn h-9 w-9 shrink-0 text-lg" aria-label="Library" title="Library">
                <Icon name="back" />
              </Link>
              <div className="min-w-0 flex-1">
                <h1 className="truncate text-base font-semibold text-slate-900" title={folder.data.name}>{folder.data.name}</h1>
                <p className="text-xs text-slate-500">Sources</p>
              </div>
              <SyncBadge align="start" />
              <button className="icon-btn h-9 w-9 shrink-0 text-lg" onClick={() => setLeftOpen(false)} aria-label="Hide files" title="Hide files">
                <Icon name="sidebar" />
              </button>
            </header>
            <div className="space-y-2 border-b border-slate-100 p-3">
              {code ? <UpdateBar courseId={courseId} code={code} onError={setError} /> : <p className="text-xs text-slate-500">Make this folder a course to see its files.</p>}
              {code && <CodeLine folder={folder} code={code} />}
              {!!sources.length && (
                <div role="group" aria-label="Show" className="flex flex-wrap gap-1">
                  {(["all", ...Object.keys(STATE)] as (SourceState | "all")[]).map((st) => {
                    const n = st === "all" ? sources.length : counts[st];
                    if (st !== "all" && !n) return null;
                    return (
                      <button key={st} aria-pressed={filter === st} onClick={() => setFilter(st)} className="btn btn-ghost btn-sm">
                        {st === "all" ? "All" : STATE[st][0]} <span className="tabular-nums text-slate-400">{n}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto pb-4">
              {code && !sources.length && (
                <p className="m-3 rounded-xl border border-dashed border-slate-300 p-4 text-center text-xs text-slate-500">
                  No sources yet. Put the course&apos;s files in its folder on the Mac, then press <strong>Update sources</strong>.
                </p>
              )}
              {CLASSES.map(({ key, label }) => {
                const list = shown.filter((s) => s.data.class === key);
                if (!list.length) return null;
                return (
                  <section key={key} aria-labelledby={`cls-${key}`}>
                    <h2 id={`cls-${key}`} className="sticky top-0 z-10 bg-white/95 px-3 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-wide text-slate-500 backdrop-blur">
                      {label} <span className="tabular-nums text-slate-400">{list.length}</span>
                    </h2>
                    <ul>
                      {list.map((s) => (
                        <SourceRow
                          key={s.id}
                          source={s}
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
          </aside>
        )}

        {/* The file itself, read from the Mac. */}
        <main className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-h-12 shrink-0 items-center gap-2 border-b border-slate-200 bg-white px-3 py-1.5">
            {!showLeft && (
              <button className="icon-btn h-9 w-9 shrink-0 text-lg" onClick={() => setLeftOpen(true)} aria-label="Show files" title="Show files">
                <Icon name="sidebar" />
              </button>
            )}
            {file ? (
              <>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-slate-900" title={file.data.path}>{file.data.name}</span>
                  <span className="block truncate text-xs text-slate-500">
                    {[file.data.path.includes("/") ? file.data.path.slice(0, file.data.path.lastIndexOf("/")) : "", size(file.data.size), file.data.processed && `processed ${new Date(file.data.processed.at).toLocaleDateString()}`, file.data.state === "failed" && file.data.error].filter(Boolean).join(" · ")}
                  </span>
                </span>
                <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${STATE[file.data.state][1]}`}>{STATE[file.data.state][0]}</span>
                {file.data.state !== "deleted" && (
                  <button className="btn btn-ghost btn-sm shrink-0" onClick={() => void markProcessed([file], file.data.state !== "processed")} title={file.data.state === "processed" ? "Mark as not processed" : "Mark as processed (until the pipeline does it)"}>
                    {file.data.state === "processed" ? "Unmark" : "Mark processed"}
                  </button>
                )}
                <button className="btn btn-ghost btn-sm shrink-0 text-rose-700" onClick={() => setRemoving(file)}>
                  <Icon name="trash" /> Remove…
                </button>
              </>
            ) : (
              <span className="min-w-0 flex-1 text-sm text-slate-500">{code ? "Pick a file to preview it" : folder.data.name}</span>
            )}
            {code && !showRight && (
              <button className="icon-btn h-9 w-9 shrink-0 text-lg" onClick={() => setRightOpen(true)} aria-label="Show chat and study pages" title="Show chat and study pages">
                <Icon name="panel" />
              </button>
            )}
          </div>
          {error && <p role="alert" className="m-3 whitespace-pre-line rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">{error}<button className="ml-2 underline" onClick={() => setError("")}>Dismiss</button></p>}
          <div className="min-h-0 flex-1 overflow-y-auto" data-source-preview>
            {!code ? (
              <div className="mx-auto max-w-xl p-6"><CourseSetup folder={folder} /></div>
            ) : !file ? (
              <p className="flex h-full items-center justify-center p-8 text-center text-sm text-slate-500">{sources.length ? "Pick a file on the left to read it here." : "No files yet."}</p>
            ) : host.status === "ready" ? (
              <SourcePreview host={host.host} course={code} source={file} onText={setText} />
            ) : (
              <p className="flex h-full items-center justify-center p-8 text-center text-sm text-slate-500">
                {host.status === "loading" ? "Finding the Mac…" : host.status === "error" ? host.error : "The Mac's bridge isn't reachable, so its files can't be shown. Is it awake, with the bridge running?"}
              </p>
            )}
          </div>
        </main>

        {/* The chat about the course's files, and what the pipeline makes of them. */}
        {showRight && code && (
          <aside aria-label="Course panel" className={`flex w-[min(26rem,40vw)] shrink-0 flex-col border-l border-slate-200 bg-white ${wide ? "" : "absolute inset-y-0 right-0 z-30 w-[min(26rem,100vw)] shadow-lift"}`}>
            <div className="flex shrink-0 items-center border-b border-slate-200 px-2 py-2" role="tablist" aria-label="Course panel">
              {(["chat", "pages", "orphans"] as const).map((t) => (
                <button
                  key={t}
                  role="tab"
                  aria-selected={tab === t}
                  className="relative px-3 py-1.5 text-sm font-medium text-slate-500 transition-colors hover:text-slate-900 aria-selected:text-slate-900 aria-selected:after:absolute aria-selected:after:inset-x-3 aria-selected:after:-bottom-2 aria-selected:after:h-0.5 aria-selected:after:rounded-full aria-selected:after:bg-brand-600 pointer-coarse:px-4 pointer-coarse:py-2.5"
                  onClick={() => setTab(t)}
                >
                  {t === "chat" ? "Chat" : t === "pages" ? "Study pages" : `Orphans${tray?.length ? ` ${tray.length}` : ""}`}
                </button>
              ))}
              <button className="icon-btn ml-auto h-9 w-9 text-lg" onClick={() => setRightOpen(false)} aria-label="Hide the panel" title="Hide the panel">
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
                source={{ chip, prepare, intro: CHAT_INTRO }}
              />
            </div>
            {tab === "pages" && (
              <div className="min-h-0 flex-1 overflow-y-auto p-3">
                <PipelinePanel course={folder} sources={sources} onError={setError} picked={[...picked].filter((id) => sources.some((s) => s.id === id))} onPicked={() => setPicked(new Set())} />
              </div>
            )}
            {tab === "orphans" && (
              <div className="min-h-0 flex-1 overflow-y-auto p-3">
                <p className="mb-2 text-sm text-slate-500">Sections left empty when their source was removed. Their ink is kept; put one back to see it in its notebook.</p>
                {!tray?.length && <p className="text-sm text-slate-400">Nothing here.</p>}
                <ul className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 bg-white">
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

function SourceRow({ source: s, open, onOpen, picked, onPick }: { source: SourceEntity; open: boolean; onOpen(): void; picked: boolean; onPick(on: boolean): void }) {
  const [label, tone] = STATE[s.data.state];
  const dir = s.data.path.includes("/") ? s.data.path.slice(0, s.data.path.lastIndexOf("/")) : "";
  return (
    <li className={`flex items-center gap-2 px-3 py-1.5 text-sm ${open ? "bg-brand-50" : "hover:bg-slate-50"}`} data-testid="source-row">
      <input type="checkbox" aria-label={`Pick ${s.data.name} to process`} disabled={s.data.state === "deleted"} checked={picked} onChange={(e) => onPick(e.target.checked)} />
      <button className="min-w-0 flex-1 text-left" onClick={onOpen} aria-current={open ? "true" : undefined} title={s.data.path}>
        <span className={`block truncate ${open ? "font-medium text-brand-800" : "text-slate-800"}`}>{s.data.name}</span>
        <span className="block truncate text-[11px] text-slate-500">{[dir, size(s.data.size)].filter(Boolean).join(" · ")}</span>
      </button>
      <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${tone}`}>{label}</span>
    </li>
  );
}

/** The course folder's name on the Mac, set once per folder. */
function CourseSetup({ folder }: { folder: FolderEntity }) {
  const [code, setCode] = useState(() => suggestCode(folder.data.name));
  const ok = COURSE_RE.test(code.trim());
  return (
    <form
      className="rounded-2xl border border-slate-200 bg-white p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) void putEntities([{ ...folder, data: { ...folder.data, course: { code: code.trim() } } }]);
      }}
    >
      <h2 className="font-medium text-slate-900">Make this folder a course</h2>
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
    <p className="text-xs text-slate-500">
      Course <strong className="text-slate-700">{code}</strong> · on the Mac in <code className="rounded bg-slate-100 px-1">~/padSync/Courses/{code}/</code>{" "}
      <button
        className="underline-offset-2 hover:underline"
        onClick={() => {
          const next = prompt("The course folder's name on the Mac", code)?.trim();
          if (next && COURSE_RE.test(next) && next !== code) void putEntities([{ ...folder, data: { ...folder.data, course: { ...folder.data.course, code: next } } }]);
        }}
      >
        Change
      </button>
    </p>
  );
}

/** Update sources: asks the Mac, waits for its scan, and saves what changed. */
function UpdateBar({ courseId, code, onError }: { courseId: string; code: string; onError(e: string): void }) {
  // Remembered, so a reload while the Mac scans still picks the result up.
  const [jobId, setJobId] = useStoredState<string | null>(`padsync.sources.job.${courseId}`, null);
  const [status, setStatus] = useState<{ phase: "idle" | "queued" | "running" | "away"; line?: string }>({ phase: "idle" });
  const [last, setLast] = useStoredState<string | null>(`padsync.sources.last.${courseId}`, null);

  const finish = useCallback(async (output: string) => {
    const scan = parseScan(output);
    if (!scan) throw new Error("The Mac's scan couldn't be read.");
    if (!scan.found) {
      setLast(`No folder at ${scan.folder} on the Mac yet. Make it and put the course's files in it.`);
      return;
    }
    const r = await saveScan(courseId, scan);
    const down = downloadSummary(scan);
    setLast(`${down.line ? `${down.line} · ` : ""}${summary(r)}${scan.skipped.length ? ` · skipped ${scan.skipped.length}: ${scan.skipped.slice(0, 3).join("; ")}` : ""} · ${new Date(scan.scannedAt).toLocaleString()}`);
    if (down.errors.length) onError(down.errors.slice(0, 5).join("\n"));
  }, [courseId, setLast, onError]);

  useEffect(() => {
    if (!jobId) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const job = await getScanJob(jobId);
        if (!live) return;
        if (job.status === "done" || job.status === "error" || job.status === "cancelled") {
          setJobId(null);
          setStatus({ phase: "idle" });
          if (job.status === "done") await finish(job.output);
          else onError(job.error ?? "The scan was cancelled.");
          return;
        }
        const away = job.status === "queued" && Date.now() - Date.parse(job.createdAt) > AWAY_MS;
        // While it downloads from Canvas or Panopto, the output is its latest progress line.
        setStatus({ phase: away ? "away" : job.status === "running" ? "running" : "queued", line: job.status === "running" ? job.output.split("\n").filter(Boolean).pop() : undefined });
      } catch (e) {
        if (!live) return;
        setStatus({ phase: "away", line: (e as Error).message });
      }
      timer = setTimeout(poll, 1500);
    };
    void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [jobId, setJobId, finish, onError]);

  const busy = !!jobId;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        className="btn btn-primary btn-sm"
        disabled={busy}
        onClick={async () => {
          onError("");
          try {
            setJobId(await requestScan(courseId, code));
            setStatus({ phase: "queued" });
          } catch (e) {
            onError((e as Error).message);
          }
        }}
      >
        <Icon name="refresh" className={busy ? "animate-spin motion-reduce:animate-none" : ""} /> Update sources
      </button>
      <span className="min-w-0 flex-1 basis-full text-xs text-slate-600" role="status">
        {status.phase === "queued" && "Asking the Mac…"}
        {status.phase === "running" && (status.line ?? "The Mac is scanning the course folder…")}
        {status.phase === "away" && (status.line ?? "Waiting for the Mac. Is it awake, with an up-to-date bridge running?")}
        {status.phase === "idle" && (last ?? "Scans the course folder on the Mac for new, changed and removed files.")}
      </span>
      {busy && (
        <button className="btn btn-ghost btn-sm" onClick={() => { void fetch(`/api/jobs/${encodeURIComponent(jobId!)}/cancel`, { method: "POST" }); setJobId(null); setStatus({ phase: "idle" }); }}>
          Cancel
        </button>
      )}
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
          <p className="text-xs text-slate-500">The file on the Mac stays; the next Update sources finds it again unless you move it out of the course folder.</p>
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
