"use client";
import { useState } from "react";
import { issueCounts, KIND_LABEL, type ConversionReport } from "@/lib/fidelity";
import { Dialog } from "./Dialog";

/**
 * What a conversion would lose, before it happens (FT-016): the issues by page, the page each is
 * on with a snippet to compare against the source, and Cancel (nothing written or downloaded) or
 * Continue anyway. Shown when a check finds something, or when asked for.
 */
export function FidelityPreviewDialog({ report, onCancel, onContinue, alternative }: {
  report: ConversionReport; onCancel: () => void; onContinue: () => void;
  /** Another way to go on, e.g. export only the pages shown on screen. */
  alternative?: { label: string; onChoose: () => void };
}) {
  const [at, setAt] = useState(report.issues[0]?.pageIndex ?? 0);
  const counts = issueCounts(report);
  const page = report.pages.find((p) => p.index === at);
  const importing = report.direction === "import";
  return (
    <Dialog title={`${importing ? "Before importing" : "Before exporting"} ${report.sourceName}`} onClose={onCancel} onSubmit={onContinue} size="max-w-2xl">
      <p role="status" className="mt-1 text-sm text-slate-600" data-fidelity-summary>
        {report.totalPages} {report.totalPages === 1 ? "page" : "pages"}
        {report.issues.length ? ` · ${report.issues.length} ${report.issues.length === 1 ? "thing" : "things"} won't come through as in the ${importing ? "source" : "notebook"}: ${counts.map((c) => `${c.count} × ${c.label.toLowerCase()}`).join(", ")}` : " · nothing lost"}
      </p>
      <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_1fr]">
        <ul className="max-h-72 space-y-1 overflow-y-auto pr-1" aria-label="What won't come through">
          {report.issues.map((i) => (
            <li key={i.id}>
              <button type="button" onClick={() => setAt(i.pageIndex)} aria-pressed={i.pageIndex === at} data-fidelity-issue={i.kind}
                className={`w-full rounded-lg px-2 py-1.5 text-left text-sm ${i.pageIndex === at ? "bg-amber-50 ring-1 ring-amber-300" : "hover:bg-slate-50"}`}>
                <span className={`font-medium ${i.severity === "error" ? "text-red-700" : "text-amber-800"}`}>{KIND_LABEL[i.kind]}</span>
                <span className="block text-xs text-slate-600">{i.locationLabel}: {i.detail}</span>
              </button>
            </li>
          ))}
        </ul>
        <section aria-label="The page" className="rounded-lg border border-slate-200 p-3 text-sm" data-fidelity-page={at}>
          <p className="font-medium text-slate-900">{page ? `Page ${at + 1}: ${page.label}` : `Page ${at + 1}`}</p>
          {page?.previewSnippet && <p className="mt-1 text-slate-600">{page.previewSnippet}…</p>}
          <p className="mt-2 text-xs text-slate-500">Compare it with the same place in the {importing ? "file" : "notebook"} before you go on.</p>
        </section>
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn btn-secondary" onClick={onCancel} data-autofocus>Cancel</button>
        {alternative && <button type="button" className="btn btn-secondary" onClick={alternative.onChoose}>{alternative.label}</button>}
        <button type="submit" className="btn btn-primary">{importing ? "Import anyway" : "Export anyway"}</button>
      </div>
    </Dialog>
  );
}
