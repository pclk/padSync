"use client";

import { useLiveQuery } from "dexie-react-hooks";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useState } from "react";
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

// A course's sources (docs/sources.md): what Update sources found in the course's folder on the
// Mac, the state of each, removing one (after showing what it fed), and the orphan tray.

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

  if (folder === undefined || !sources) return null;
  if (!folder || folder.deleted || folder.kind !== "folder")
    return (
      <p className="p-8 text-sm text-slate-600">
        This folder isn&apos;t here. <Link href="/" className="text-brand-700 underline">Back to the library</Link>
      </p>
    );
  const code = folder.data.course?.code;
  const counts = Object.fromEntries((Object.keys(STATE) as SourceState[]).map((s) => [s, sources.filter((x) => x.data.state === s).length])) as Record<SourceState, number>;
  const shown = filter === "all" ? sources : sources.filter((s) => s.data.state === filter);

  return (
    <div className="mx-auto min-h-dvh max-w-5xl px-4 pb-16 pt-5 sm:px-8">
      <header className="mb-6 flex flex-wrap items-center gap-3">
        <Link href="/" className="icon-btn h-9 w-9 text-lg" aria-label="Library" title="Library">
          <Icon name="back" />
        </Link>
        <div className="min-w-0">
          <h1 className="break-words text-2xl font-semibold tracking-tight text-slate-900">{folder.data.name}</h1>
          <p className="text-sm text-slate-500">Sources</p>
        </div>
        <SyncBadge align="start" />
      </header>

      {code ? <UpdateBar courseId={courseId} code={code} onError={setError} /> : <CourseSetup folder={folder} />}
      {code && <CodeLine folder={folder} code={code} />}
      {error && <p role="alert" className="mb-4 whitespace-pre-line rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">{error}</p>}
      {code && <PipelinePanel course={folder} sources={sources} onError={setError} picked={[...picked].filter((id) => sources.some((s) => s.id === id))} onPicked={() => setPicked(new Set())} />}

      {!!sources.length && (
        <div role="group" aria-label="Show" className="mb-4 flex flex-wrap gap-1.5">
          {(["all", ...Object.keys(STATE)] as (SourceState | "all")[]).map((s) => {
            const n = s === "all" ? sources.length : counts[s];
            if (s !== "all" && !n) return null;
            return (
              <button key={s} aria-pressed={filter === s} onClick={() => setFilter(s)} className="btn btn-ghost btn-sm">
                {s === "all" ? "All" : STATE[s][0]} <span className="tabular-nums text-slate-400">{n}</span>
              </button>
            );
          })}
        </div>
      )}

      {code && !sources.length && (
        <p className="rounded-2xl border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500">
          No sources yet. Put the course&apos;s files in its folder on the Mac, then press <strong>Update sources</strong>.
        </p>
      )}

      {CLASSES.map(({ key, label }) => {
        const list = shown.filter((s) => s.data.class === key);
        if (!list.length) return null;
        return (
          <section key={key} className="mb-6" aria-labelledby={`cls-${key}`}>
            <h2 id={`cls-${key}`} className="mb-2 text-sm font-semibold uppercase tracking-wide text-slate-500">
              {label} <span className="tabular-nums text-slate-400">{list.length}</span>
            </h2>
            <ul className="divide-y divide-slate-100 overflow-hidden rounded-2xl border border-slate-200 bg-white">
              {list.map((s) => (
                <SourceRow
                  key={s.id}
                  source={s}
                  onRemove={() => setRemoving(s)}
                  picked={picked.has(s.id)}
                  onPick={(on) => setPicked((old) => { const n = new Set(old); if (on) n.add(s.id); else n.delete(s.id); return n; })}
                />
              ))}
            </ul>
          </section>
        );
      })}

      {!!tray?.length && (
        <section className="mt-10" aria-labelledby="orphans">
          <h2 id="orphans" className="mb-1 text-sm font-semibold uppercase tracking-wide text-slate-500">Orphan tray</h2>
          <p className="mb-2 text-sm text-slate-500">Sections left empty when their source was removed. Their ink is kept; put one back to see it in its notebook.</p>
          <ul className="divide-y divide-slate-100 overflow-hidden rounded-2xl border border-slate-200 bg-white">
            {tray.map((o) => (
              <li key={o.section.id} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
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
        </section>
      )}

      {removing && <RemoveDialog source={removing} onClose={() => setRemoving(null)} />}
    </div>
  );
}

function SourceRow({ source: s, onRemove, picked, onPick }: { source: SourceEntity; onRemove(): void; picked: boolean; onPick(on: boolean): void }) {
  const [label, tone] = STATE[s.data.state];
  const dir = s.data.path.includes("/") ? s.data.path.slice(0, s.data.path.lastIndexOf("/")) : "";
  return (
    <li className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-sm" data-testid="source-row">
      <input type="checkbox" aria-label={`Pick ${s.data.name} to process`} disabled={s.data.state === "deleted"} checked={picked} onChange={(e) => onPick(e.target.checked)} />
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium text-slate-800" title={s.data.path}>{s.data.name}</span>
        <span className="block truncate text-xs text-slate-500">
          {[dir, size(s.data.size), s.data.processed && `processed ${new Date(s.data.processed.at).toLocaleDateString()}`, s.data.state === "failed" && s.data.error].filter(Boolean).join(" · ")}
        </span>
      </span>
      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${tone}`}>{label}</span>
      {s.data.state !== "deleted" && (
        <button className="btn btn-ghost btn-sm" onClick={() => void markProcessed([s], s.data.state !== "processed")} title={s.data.state === "processed" ? "Mark as not processed" : "Mark as processed (until the pipeline does it)"}>
          {s.data.state === "processed" ? "Unmark" : "Mark processed"}
        </button>
      )}
      <button className="btn btn-ghost btn-sm text-rose-700" onClick={onRemove}>
        <Icon name="trash" /> Remove…
      </button>
    </li>
  );
}

/** The course folder's name on the Mac, set once per folder. */
function CourseSetup({ folder }: { folder: FolderEntity }) {
  const [code, setCode] = useState(() => suggestCode(folder.data.name));
  const ok = COURSE_RE.test(code.trim());
  return (
    <form
      className="mb-6 rounded-2xl border border-slate-200 bg-white p-4"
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
    <p className="mb-4 text-xs text-slate-500">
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
    <div className="mb-2 flex flex-wrap items-center gap-3 rounded-2xl border border-slate-200 bg-white p-3">
      <button
        className="btn btn-primary"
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
      <span className="min-w-0 flex-1 text-sm text-slate-600" role="status">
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
