import { useMemo, useRef, useState } from "react";
import { downloadFile } from "@/lib/download";
import { addItem, columnWidth, computeAutoFit, estimate, exportReferenceSheetPdf, formulaError, layoutSheet, moveItem, newSheet, removeItem, saveSheet, SheetOverflow, type Measure, type ReferenceSheetConfig } from "@/lib/reference-sheet";
import type { FolderEntity } from "@/lib/types";
import { DEFAULT_WORKBOOK, exportWorkbook, type WorkbookOptions } from "@/lib/workbook-export";
import { Dialog } from "../Dialog";
import { ProgressBar } from "../ProgressBar";

// Paper study on the course page: a printable self-test workbook with its answer key (FT-038), and
// a reference sheet for the exam that has to fit its page limit (FT-039).

const safe = (s: string) => s.replace(/[\\/:*?"<>|]/g, "_");

/** Reusable off-screen host so measuring many items avoids repeated body append/remove churn. */
let measureHost: HTMLDivElement | null = null;
const domMeasure: Measure = (item, c) => {
  if (typeof document === "undefined") return estimate(item, c);
  if (!measureHost || !measureHost.isConnected) {
    measureHost = document.createElement("div");
    document.body.append(measureHost);
  }
  measureHost.style.cssText = `position:fixed;left:-100000px;top:0;width:${columnWidth(c)}px;font:${c.fontSizePt}pt system-ui,sans-serif;pointer-events:none;visibility:hidden`;
  measureHost.innerHTML = item.kind === "figure" ? `<div style="height:${estimate(item, c)}px"></div>` : `<div>${item.title ? `<b>${item.title}</b>` : ""}${item.kind === "text" ? item.markdown.replace(/</g, "&lt;").replace(/\n/g, "<br>") : item.latex}</div>`;
  const h = measureHost.offsetHeight || estimate(item, c);
  return Math.max(h, estimate(item, c) * 0.6);
};

export function CourseExports({ course }: { course: FolderEntity }) {
  const [workbook, setWorkbook] = useState(false);
  const [sheet, setSheet] = useState(false);
  return (
    <section aria-label="Print" className="flex flex-wrap gap-2 rounded-xl border border-slate-200 bg-white p-2.5 text-sm" data-course-exports>
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => setWorkbook(true)}>Export printable workbook</button>
      <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSheet(true)}>Reference sheet</button>
      {workbook && <WorkbookDialog course={course} onClose={() => setWorkbook(false)} />}
      {sheet && <SheetBuilder course={course} onClose={() => setSheet(false)} />}
    </section>
  );
}

function WorkbookDialog({ course, onClose }: { course: FolderEntity; onClose(): void }) {
  const [o, setO] = useState<WorkbookOptions>(DEFAULT_WORKBOOK);
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [pages, setPages] = useState<{ done: number; total: number } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const run = async () => {
    if (busy) return;
    setBusy(true);
    setStatus("");
    setPages({ done: 0, total: 0 });
    const ctl = (abort.current = new AbortController());
    try {
      const r = await exportWorkbook(course, o, undefined, { signal: ctl.signal, onProgress: (done, total) => setPages({ done, total }) });
      downloadFile(`${safe(course.data.name)} self-test.pdf`, r.pdf, "application/pdf");
      setStatus(`${r.questions.length} questions on ${r.pages.questionPages.length} pages${o.includeAnswerKey ? `, answer key on ${r.pages.answerPages.length}` : ""}.${r.weakFound ? "" : " No weak areas recorded yet: the course's problems in order."}`);
    } catch (e) { setStatus(ctl.signal.aborted ? "Export cancelled." : (e as Error).message); }
    finally { setBusy(false); setPages(null); }
  };
  return (
    <Dialog title="Printable workbook" onClose={onClose} onSubmit={() => void run()} size="max-w-md">
      <div className="mt-2 space-y-2 text-sm">
        <label className="flex items-center gap-2">Paper <select value={o.paper} onChange={(e) => setO({ ...o, paper: e.target.value as WorkbookOptions["paper"] })}><option value="a4">A4</option><option value="letter">US Letter</option></select></label>
        <label className="flex items-center gap-2">Questions <input type="number" min={1} max={30} className="w-16 rounded border border-slate-200 px-1" value={o.maxQuestions} onChange={(e) => setO({ ...o, maxQuestions: Math.max(1, Number(e.target.value) || 1) })} /></label>
        <label className="flex items-center gap-2">Writing space <select value={o.template} onChange={(e) => setO({ ...o, template: e.target.value as WorkbookOptions["template"] })}><option value="lines">Lined</option><option value="grid">Grid</option><option value="dots">Dots</option><option value="plain">Blank</option></select></label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={o.includeAnswerKey} onChange={(e) => setO({ ...o, includeAnswerKey: e.target.checked })} /> Answer key after the questions</label>
        {pages && <PagesProgress {...pages} onCancel={() => abort.current?.abort()} />}
        {status && <p role="status" className="text-xs text-slate-600">{status}</p>}
      </div>
      <div className="mt-4 flex justify-end gap-2"><button type="button" className="btn btn-secondary" onClick={onClose} data-autofocus>Close</button><button type="submit" className="btn btn-primary" disabled={busy}>{busy ? "Exporting…" : "Export PDF"}</button></div>
    </Dialog>
  );
}

function SheetBuilder({ course, onClose }: { course: FolderEntity; onClose(): void }) {
  const [c, setC] = useState<ReferenceSheetConfig>(() => course.data.course?.referenceSheet ?? newSheet(course.id, `${course.data.course?.code ?? course.data.name} reference sheet`));
  const [formula, setFormula] = useState("");
  const [text, setText] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const layout = useMemo(() => layoutSheet(c, domMeasure), [c]);
  const update = (next: ReferenceSheetConfig) => { setC(next); void saveSheet(next); };
  const addFigure = async (file: File) => {
    const { encodeImage } = await import("@/lib/page-images");
    const img = await encodeImage(file);
    if (img) update(addItem(c, { kind: "figure", src: img.src, width: img.width, height: img.height, caption: file.name.replace(/\.\w+$/, "") }));
  };
  const [pages, setPages] = useState<{ done: number; total: number } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const exportPdf = async () => {
    if (busy) return;
    setBusy(true);
    setStatus("");
    setPages({ done: 0, total: layout.pages.length });
    const ctl = (abort.current = new AbortController());
    try {
      downloadFile(`${safe(c.title)}.pdf`, await exportReferenceSheetPdf(c, domMeasure, undefined, { signal: ctl.signal, onProgress: (done, total) => setPages({ done, total }) }), "application/pdf");
      setStatus(`Exported ${layout.pages.length} / ${c.maxPages} pages.`);
    } catch (e) { setStatus(ctl.signal.aborted ? "Export cancelled." : e instanceof SheetOverflow ? e.message : (e as Error).message); }
    finally { setBusy(false); setPages(null); }
  };
  return (
    <Dialog title="Reference sheet" onClose={onClose} onSubmit={() => void exportPdf()} size="max-w-2xl">
      <div className="mt-2 space-y-2 text-sm" data-sheet-builder>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select aria-label="Paper" value={c.paper} onChange={(e) => update({ ...c, paper: e.target.value as ReferenceSheetConfig["paper"] })}><option value="a4">A4</option><option value="letter">Letter</option></select>
          <select aria-label="Orientation" value={c.orientation} onChange={(e) => update({ ...c, orientation: e.target.value as ReferenceSheetConfig["orientation"] })}><option value="portrait">Portrait</option><option value="landscape">Landscape</option></select>
          <label>Pages allowed <input type="number" min={1} max={8} className="w-12 rounded border border-slate-200 px-1" value={c.maxPages} onChange={(e) => update({ ...c, maxPages: Math.max(1, Number(e.target.value) || 1) })} /></label>
          <span>{c.columns} columns · {c.fontSizePt} pt</span>
          <span role="status" className={`ml-auto rounded-full px-2 py-0.5 font-medium ${layout.fits ? "bg-emerald-50 text-emerald-800" : "bg-rose-50 text-rose-800"}`} data-sheet-fit>{layout.fits ? `Fits: ${layout.pages.length} / ${c.maxPages} pages` : `${layout.overflow.length} item${layout.overflow.length === 1 ? "" : "s"} over ${c.maxPages} pages`}</span>
          {!layout.fits && <button type="button" className="btn btn-secondary btn-sm" onClick={() => { const f = computeAutoFit(c, domMeasure); if (f) update(f); else setStatus("Can't fit it without going below readable sizes: remove some items."); }}>Auto-fit</button>}
        </div>
        <ul className="max-h-56 space-y-1 overflow-y-auto">
          {c.items.map((i) => {
            const err = i.kind === "formula" ? formulaError(i.latex) : null;
            return (
              <li key={i.id} className={`flex items-center gap-2 rounded border px-2 py-1 ${layout.overflow.some((o) => o.id === i.id) ? "border-rose-300" : "border-slate-200"}`} data-sheet-item={i.kind}>
                <span className="min-w-0 flex-1 truncate">{i.kind === "formula" ? i.latex : i.kind === "text" ? i.markdown : `Figure: ${i.caption ?? ""}`}</span>
                {err && <span className="text-xs text-rose-700" title={err}>formula error</span>}
                <button type="button" className="icon-btn h-7 w-7" aria-label="Up" onClick={() => update(moveItem(c, i.id, -1))}>↑</button>
                <button type="button" className="icon-btn h-7 w-7" aria-label="Down" onClick={() => update(moveItem(c, i.id, 1))}>↓</button>
                <button type="button" className="icon-btn h-7 w-7 text-rose-600" aria-label="Remove" onClick={() => update(removeItem(c, i.id))}>×</button>
              </li>
            );
          })}
        </ul>
        <div className="flex gap-1"><input className="min-w-0 flex-1 rounded border border-slate-200 px-1" placeholder="Formula (LaTeX)" value={formula} onChange={(e) => setFormula(e.target.value)} /><button type="button" className="btn btn-secondary btn-sm" disabled={!formula.trim()} onClick={() => { update(addItem(c, { kind: "formula", latex: formula.trim() })); setFormula(""); }}>Add formula</button></div>
        <div className="flex gap-1"><textarea className="h-14 min-w-0 flex-1 rounded border border-slate-200 px-1" placeholder="A note (Markdown)" value={text} onChange={(e) => setText(e.target.value)} /><button type="button" className="btn btn-secondary btn-sm" disabled={!text.trim()} onClick={() => { update(addItem(c, { kind: "text", markdown: text.trim() })); setText(""); }}>Add text</button></div>
        <label className="btn btn-ghost btn-sm">Add a figure (image)<input type="file" accept="image/*" className="sr-only" onChange={(e) => { const f = e.target.files?.[0]; if (f) void addFigure(f); e.target.value = ""; }} /></label>
        {pages && <PagesProgress {...pages} onCancel={() => abort.current?.abort()} />}
        {status && <p role="status" className="text-xs text-slate-600">{status}</p>}
      </div>
      <div className="mt-4 flex justify-end gap-2"><button type="button" className="btn btn-secondary" onClick={onClose} data-autofocus>Close</button><button type="submit" className="btn btn-primary" disabled={!layout.fits || busy}>{busy ? "Exporting…" : "Export PDF"}</button></div>
    </Dialog>
  );
}

/** "Page 4 of 12" with Cancel (performance plan 2.4); laying out, before the first page, has no total yet. */
function PagesProgress({ done, total, onCancel }: { done: number; total: number; onCancel(): void }) {
  return <ProgressBar value={total ? done / total : null} label="PDF export progress" detail={total ? `Page ${Math.min(total, done + 1)} of ${total}` : "Laying out the pages…"} onCancel={onCancel} />;
}
