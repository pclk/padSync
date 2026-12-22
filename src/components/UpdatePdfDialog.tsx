import { useRef, useState } from "react";
import { applyPdfRevision, planPdfRevision, type PdfRevisionPlan } from "@/lib/pdf-migration";
import { pdfOnServer } from "@/lib/pdf";
import { readRevisedPdf, storeRevisedPdf, type RevisedPdf } from "@/lib/pdf-revise";
import { Dialog } from "./Dialog";
import { mb, ProgressBar } from "./ProgressBar";

// Replacing a notebook's PDF with a revised one (FT-034): the revised file is read here, matched
// page by page against the one the notebook has, and the plan shown — pages whose ink carries over,
// pages whose ink waits to be placed (rewritten or gone), new pages — before anything is uploaded
// or written. Cancel leaves the notebook and the server as they were.

const PREVIEW_ID = "revision-preview";

export function UpdatePdfDialog({ notebookId, onClose }: { notebookId: string; onClose(): void }) {
  const [revised, setRevised] = useState<RevisedPdf | null>(null);
  const [plan, setPlan] = useState<PdfRevisionPlan | null>(null);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  // A long read or upload: how far it is, and its Cancel (performance plan 2.3).
  const [work, setWork] = useState<{ value: number | null; detail: string } | null>(null);
  const abort = useRef<AbortController | null>(null);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    setStatus("");
    const ctl = (abort.current = new AbortController());
    setWork({ value: null, detail: "Opening the revised PDF…" });
    try {
      const r = await readRevisedPdf(file, ctl.signal, (i, n) => setWork({ value: i / n, detail: `Reading page ${i} of ${n}` }));
      setRevised(r);
      setWork({ value: null, detail: "Matching pages…" });
      const p = await planPdfRevision(notebookId, PREVIEW_ID, file.name, r.pages);
      if (!p.oldDocumentId) throw new Error("This notebook has no PDF pages to update.");
      setPlan(p);
      setStatus("");
    } catch (e) {
      setStatus(ctl.signal.aborted ? "" : (e as Error).message);
    } finally {
      setWork(null);
      setBusy(false);
    }
  };

  const apply = async () => {
    if (!revised || !plan) return;
    setBusy(true);
    try {
      const ctl = (abort.current = new AbortController());
      // A PDF kept on one device by choice stays there when it's revised.
      const local = !(await pdfOnServer(plan.oldDocumentId, ctl.signal));
      setStatus("");
      setWork({ value: local ? null : 0, detail: local ? "Storing the revised PDF…" : "Uploading the revised PDF…" });
      const id = await storeRevisedPdf(revised, notebookId, { local, signal: ctl.signal, onProgress: (done, total) => setWork({ value: done / total, detail: `Uploading the revised PDF: ${mb(done, total)}` }) });
      setWork({ value: null, detail: "Moving your ink…" });
      // The same plan, now naming the stored file.
      await applyPdfRevision(await planPdfRevision(notebookId, id, revised.file.name, revised.pages));
      onClose();
    } catch (e) {
      setStatus(abort.current?.signal.aborted ? "" : (e as Error).message);
      setWork(null);
      setBusy(false);
    }
  };

  const matched = plan?.matches.filter((m) => m.status === "matched") ?? [];
  const toPlace = plan?.matches.filter((m) => m.status !== "matched" && m.annotations > 0) ?? [];
  const dropped = plan?.matches.filter((m) => m.status !== "matched" && m.annotations === 0) ?? [];
  return (
    <Dialog title="Update the PDF" onClose={onClose} onSubmit={() => void apply()} size="max-w-lg">
      {!plan ? (
        <div className="mt-3 space-y-3 text-sm text-slate-600">
          <p>Choose the revised PDF (a lecturer&apos;s updated slides, say). Pages that are still the same keep your ink; anything on a page that changed waits for you to place it.</p>
          <label className={`btn btn-primary ${busy ? "pointer-events-none opacity-50" : ""}`}>
            Choose the revised PDF
            <input type="file" accept="application/pdf,.pdf" className="sr-only" disabled={busy} onChange={(e) => void pick(e.target.files?.[0])} aria-label="Revised PDF" />
          </label>
        </div>
      ) : (
        <div className="mt-3 space-y-2 text-sm text-slate-700" data-revision-plan>
          <p role="status">{revised!.pages.length} pages in the revised PDF, {plan.matches.length} in this one.</p>
          <ul className="space-y-1">
            <li data-revision="matched">{matched.length} {matched.length === 1 ? "page stays" : "pages stay"} with {matched.reduce((a, m) => a + m.annotations, 0)} marks on them{matched.some((m) => m.newPage !== m.oldPage) ? ", some moved to their new place" : ""}</li>
            {toPlace.length > 0 && <li data-revision="staged" className="text-amber-800">{toPlace.length} {toPlace.length === 1 ? "page" : "pages"} changed or went: {toPlace.map((m) => `page ${m.oldPage} (${m.annotations} marks${m.candidates.length ? `, likely page ${m.candidates[0]}` : ""})`).join(", ")}. Their ink waits at the top of the notebook for you to place.</li>}
            {dropped.length > 0 && <li data-revision="dropped">{dropped.length} unmarked {dropped.length === 1 ? "page" : "pages"} that changed or went will be replaced.</li>}
            {plan.added.length > 0 && <li data-revision="added">{plan.added.length} new {plan.added.length === 1 ? "page" : "pages"}: {plan.added.map((n) => n).join(", ")}</li>}
          </ul>
        </div>
      )}
      {work && <div className="mt-3"><ProgressBar value={work.value} label="PDF update progress" detail={work.detail} onCancel={() => abort.current?.abort()} /></div>}
      {status && <p role="status" className="mt-3 text-sm text-slate-600">{status}</p>}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn btn-secondary" onClick={onClose} data-autofocus>Cancel</button>
        {plan && <button type="submit" className="btn btn-primary" disabled={busy}>Update</button>}
      </div>
    </Dialog>
  );
}
