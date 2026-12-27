import { useCallback, useEffect, useRef, useState } from "react";
import { downloadCourseOffline, inspectCourseReadiness, type CourseReadiness, type DownloadProgress } from "@/lib/course-offline";
import { getSyncState, subscribeSync, syncOnce } from "@/lib/sync";
import { Icon } from "../Icons";
import { mb, ProgressBar } from "../ProgressBar";

// A course downloaded for offline study on this device (FT-015): what's here, what isn't (by name),
// and Download for offline / Retry missing. Checked again whenever it's shown and after each run.

const LABEL: Record<CourseReadiness["status"], string> = {
  not_downloaded: "Not downloaded",
  downloading: "Downloading…",
  partial: "Partly downloaded",
  ready: "Ready offline",
};

/** Catches up on rows before fetching PDFs. */
async function catchUp() {
  for (let i = 0; i < 20 && (await syncOnce({ trigger: "course download", queueMs: 0, timerLateMs: 0 })); i++);
}

export function CourseOffline({ courseId }: { courseId: string }) {
  const [r, setR] = useState<CourseReadiness | null>(null);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const abort = useRef<AbortController | null>(null);

  const check = useCallback(() => inspectCourseReadiness(courseId).then(setR, (e) => setError((e as Error).message)), [courseId]);
  useEffect(() => {
    void check();
    let lastSynced = getSyncState().lastSyncedAt;
    return subscribeSync(() => {
      const s = getSyncState();
      if (s.lastSyncedAt !== lastSynced) {
        lastSynced = s.lastSyncedAt;
        void check();
      }
    });
  }, [check]);

  const run = async () => {
    const controller = new AbortController();
    abort.current = controller;
    setError("");
    setProgress({ done: 0, total: 0 });
    try {
      setR(await downloadCourseOffline(courseId, { sync: catchUp, signal: controller.signal, onProgress: setProgress }));
    } catch (e) {
      setError((e as Error).message);
      void check();
    } finally {
      abort.current = null;
      setProgress(null);
    }
  };

  if (!r) return null;
  const busy = !!progress;
  const status = busy ? "downloading" : r.status === "downloading" ? "partial" : r.status;
  const tone = status === "ready" ? "text-emerald-700" : status === "partial" ? "text-amber-700" : "text-slate-600";
  return (
    <section aria-label="Offline" data-course-offline={status} className="rounded-xl border border-slate-200 bg-white p-2.5 text-sm">
      {/* The action moves under the status when the two don't fit side by side. */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <button type="button" className={`flex min-w-0 grow items-center gap-2 text-left font-medium pointer-coarse:min-h-11 ${tone}`} aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name="download" className="shrink-0" />
          <span className="min-w-0">
            {LABEL[status]}
            {r.pdfsTotal > 0 && <span className="ml-1 font-normal text-slate-500">· {r.pdfsReady} of {r.pdfsTotal} PDFs</span>}
          </span>
        </button>
        {busy ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => abort.current?.abort()}>Cancel</button>
        ) : (
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void run()} data-course-download>
            {status === "partial" ? "Retry missing" : status === "ready" ? "Check again" : "Download for offline"}
          </button>
        )}
      </div>
      {busy && (
        <div role="status" className="mt-1.5">
          <ProgressBar
            value={progress!.total ? (progress!.done + (progress!.bytes?.total ? progress!.bytes.loaded / progress!.bytes.total : 0)) / progress!.total : null}
            label="Offline download progress"
            detail={progress!.total ? `${progress!.done} of ${progress!.total} PDFs${progress!.current ? ` — ${progress!.current}` : ""}${progress!.bytes ? ` · ${mb(progress!.bytes.loaded, progress!.bytes.total)}` : ""}` : "Catching up on notebooks and cards…"}
          />
        </div>
      )}
      {error && <p role="alert" className="mt-1.5 text-xs text-rose-700">{error}</p>}
      {(open || status === "partial") && !busy && (
        <div className="mt-2 space-y-1 text-xs text-slate-600">
          <p>{r.notebooksReady} of {r.notebooksTotal} notebooks · {r.cardsTotal} cards{r.cardsTotal ? ` (${r.cardsReady} with review history)` : ""}</p>
          {r.missingPdfs.length > 0 && (
            <>
              <p className="font-medium text-amber-800">Missing on this device:</p>
              <ul className="list-disc space-y-0.5 pl-4" data-missing-pdfs>
                {r.missingPdfs.map((m) => (
                  <li key={m.documentId} data-missing-pdf={m.documentId}>
                    {m.name} <span className="text-slate-500">in {m.notebookTitle}{m.reason ? ` — ${m.reason}` : ""}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
          {r.downloadedAt && <p className="text-slate-500">Last downloaded {new Date(r.downloadedAt).toLocaleString()}</p>}
        </div>
      )}
    </section>
  );
}
