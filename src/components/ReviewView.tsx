import { useEffect, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { useNavigate, useSearchParams } from "react-router";
import { downloadFile } from "@/lib/download";
import type { ReturnedFile, SectionChange } from "@/lib/roundtrip";
import { applyNotebookChanges, liveSections } from "@/lib/store";
import { CardChanges } from "./cards/CardChanges";
import { Icon } from "./Icons";
import { EmptyLine, InlineError, SkeletonRows } from "./Quiet";

// The dedicated review for what the AI sends back (owner's answer P-27): full width, page by page,
// Accept or Reject each, or Accept all. Nothing changes until you accept; nothing is ever deleted.
// Opened from a chat reply's "Review AI results (N)" (L-275), in the browser tab and inside the Mac app.

type Decision = "accepted" | "rejected";

export default function ReviewView() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const jobId = params.get("job") ?? "";
  const notebookId = params.get("notebook") ?? "";
  const [files, setFiles] = useState<ReturnedFile[] | null>(null);
  const [changes, setChanges] = useState<SectionChange[] | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [decided, setDecided] = useState<Record<number, Decision>>({});
  const sections = useLiveQuery(() => liveSections(notebookId), [notebookId]);

  useEffect(() => {
    if (!jobId) return;
    fetch(`/api/jobs/${encodeURIComponent(jobId)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d) => setFiles((d as { job: { resultFiles: ReturnedFile[] } }).job.resultFiles ?? []))
      .catch(() => setError("Could not load the AI's results"));
  }, [jobId]);

  // Parsed once, against the pages as they were when the review opened: accepting one page must
  // not make the others look different.
  useEffect(() => {
    if (!files || !sections || changes) return;
    const nb = files.find((f) => f.path === "notebook.json");
    void import("@/lib/roundtrip").then(({ parseReturnedNotebook }) => {
      const parsed = nb ? parseReturnedNotebook(nb.text ?? "", sections, files) : { changes: [], problems: [] };
      setChanges(parsed.changes);
      setProblems(parsed.problems);
    });
  }, [files, sections, changes]);

  const accept = async (idx: number[]) => {
    if (!changes) return;
    await applyNotebookChanges(notebookId, idx.map((i) => changes[i]));
    setDecided((d) => ({ ...d, ...Object.fromEntries(idx.map((i) => [i, "accepted" as Decision])) }));
  };
  const open = changes ? changes.map((_, i) => i).filter((i) => !decided[i]) : [];
  const cards = files?.find((f) => f.path === "cards.json");
  const others = files?.filter((f) => f.path !== "notebook.json" && f.path !== "cards.json" && !f.path.startsWith("visual/")) ?? [];

  return (
    <main className="mx-auto w-full max-w-4xl px-6 pb-16 pt-10 sm:px-8">
      <button type="button" onClick={() => navigate(notebookId ? `/notebook?id=${encodeURIComponent(notebookId)}` : "/")} className="btn btn-ghost btn-sm -ml-2 mb-3">
        <Icon name="back" /> Back to the notebook
      </button>
      <div className="mb-6 flex items-end gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="text-2xl font-semibold text-slate-900">Review AI results</h1>
          {changes && changes.length > 0 && <p className="mt-1 text-sm text-slate-600 tabular-nums">{open.length ? `${open.length} of ${changes.length} pages to decide` : "All decided"}</p>}
        </div>
        {open.length > 1 && (
          <button type="button" className="btn btn-primary" onClick={() => void accept(open)}>
            Accept all
          </button>
        )}
      </div>
      {error && <InlineError message={error} fixLabel="Try again" onFix={() => location.reload()} />}
      {!error && (!files || !changes) && <SkeletonRows count={4} label="Loading the results" />}
      {problems.map((p) => (
        <InlineError key={p} className="mb-2" message={p} />
      ))}
      {changes && changes.length === 0 && !cards && <EmptyLine title="No page changes" message="The pages are the same as the notebook now." />}
      <ol className="flex flex-col gap-3">
        {changes?.map((c, i) => (
          <li key={i} className="card p-4" data-testid="review-change">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <p className="font-medium text-slate-900">
                  {c.kind === "update" ? (
                    <>
                      <span className="tabular-nums text-slate-400">Page {c.index + 1} · </span>
                      {c.title}
                    </>
                  ) : (
                    <>
                      <span className="text-slate-400">New page · </span>
                      {c.title}
                    </>
                  )}
                </p>
                {c.kind === "update" && <p className="mt-0.5 text-sm text-slate-600">Changes its {c.fields.join(", ")}</p>}
                {c.kind === "update" && sections && <Diff change={c} before={sections.find((s) => s.id === c.id)?.data as Record<string, unknown> | undefined} />}
              </div>
              {decided[i] ? (
                <span className="text-sm text-slate-500">{decided[i] === "accepted" ? "Accepted" : "Rejected"}</span>
              ) : (
                <div className="flex shrink-0 gap-2">
                  <button type="button" className="btn btn-sm btn-ghost" onClick={() => setDecided((d) => ({ ...d, [i]: "rejected" }))}>
                    Reject
                  </button>
                  <button type="button" className="btn btn-sm btn-primary" onClick={() => void accept([i])}>
                    Accept
                  </button>
                </div>
              )}
            </div>
          </li>
        ))}
      </ol>
      {cards && (
        <section className="mt-8">
          <h2 className="mb-2 text-base font-semibold text-slate-900">Cards</h2>
          <CardChanges jobId={jobId} text={cards.text ?? ""} />
        </section>
      )}
      {others.length > 0 && (
        <details className="mt-8 text-sm">
          <summary className="cursor-pointer text-slate-600">Other files the AI returned ({others.length})</summary>
          <ul className="mt-2 flex flex-col gap-1">
            {others.map((f) => (
              <li key={f.path} className="flex items-center gap-2">
                {/* A friendly name first; the file name is the detail (L-276). */}
                <span className="text-slate-800">{friendly(f.path)}</span>
                <span className="font-mono text-xs text-slate-400">{f.path}</span>
                <button type="button" className="btn btn-sm btn-ghost ml-auto" onClick={() => download(f)}>
                  Download
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </main>
  );
}

/** Before and after, field by field, for the text fields a change touches. */
function Diff({ change, before }: { change: Extract<SectionChange, { kind: "update" }>; before?: Record<string, unknown> }) {
  const patch = change.patch as Record<string, unknown>;
  const fields = change.fields.filter((f) => typeof patch[f] === "string" || typeof before?.[f] === "string");
  if (!fields.length) return null;
  return (
    <div className="mt-3 grid gap-3 sm:grid-cols-2">
      {fields.map((f) => (
        <div key={f} className="contents">
          <Pane label={`${f}: now`} text={String(before?.[f] ?? "")} />
          <Pane label={`${f}: proposed`} text={String(patch[f] ?? "")} />
        </div>
      ))}
    </div>
  );
}

function Pane({ label, text }: { label: string; text: string }) {
  return (
    <div className="min-w-0 rounded-lg bg-slate-50 p-3">
      <p className="mb-1 text-xs font-medium text-slate-500">{label}</p>
      <p className="max-h-48 overflow-auto whitespace-pre-wrap break-words text-sm text-slate-700 select-text">{text.slice(0, 4000) || "—"}</p>
    </div>
  );
}

function friendly(path: string) {
  const base = path.split("/").pop() ?? path;
  return base.replace(/\.[a-z0-9]+$/i, "").replace(/[-_]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

function download(f: ReturnedFile) {
  const body = f.base64 != null ? Uint8Array.from(atob(f.base64), (c) => c.charCodeAt(0)) : (f.text ?? "");
  downloadFile(f.path.replace(/\//g, "_"), body, f.mime);
}
