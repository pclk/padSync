import { lazy, Suspense, useEffect, useImperativeHandle, useState, useSyncExternalStore, type Ref } from 'react';
import { useNavigate } from "react-router";
import { nanoid } from 'nanoid';
import { cachePdf, pdfDocumentOptions, pdfEngine } from '@/lib/pdf';
import { nativeExtractPdf } from '@/lib/mac-native';
import { MAX_PDF_BYTES, PDF_PART_BYTES, pdfSections, pdfSignature, type SlidesChoice } from '@/lib/pdf-meta';
import { createNotebook } from '@/lib/store';
import { encodeCover, encodeImage } from '@/lib/page-images';
import { showNotice } from '@/lib/course-notices';

const READING_MARGIN = 0.32;
const epubSignature = (bytes: Uint8Array) => bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4;
const isHtmlFile = (f: { name: string; type: string }) => f.type === "text/html" || /\.x?html?$/i.test(f.name);
import { bookReport, htmlReport, pdfReport, type ConversionReport } from '@/lib/fidelity';
import { FidelityPreviewDialog } from './FidelityPreviewDialog';
import { Dialog } from './Dialog';
import { Icon } from './Icons';
import { keepSlides, lastSlides, SlidesPicker } from './SlidesPicker';
import { mb, ProgressBar } from './ProgressBar';
const ProblemSheetImport = lazy(() => import('./ProblemSheetImport').then(m => ({ default: m.ProblemSheetImport })));
async function api(body: unknown, signal?: AbortSignal) {
  const r = await fetch('/api/pdfs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
  const d = await r.json(); if (!r.ok) throw new Error(d.error || 'PDF upload failed'); return d;
}
function put(url: string, blob: Blob, signal: AbortSignal, progress: (n: number) => void) {
  return new Promise<void>((resolve,reject) => {
    const xhr = new XMLHttpRequest(); const abort = () => xhr.abort();
    xhr.open('PUT',url); xhr.upload.onprogress = e => progress(e.loaded);
    xhr.onload = () => { signal.removeEventListener('abort',abort); if (xhr.status >= 200 && xhr.status < 300) resolve(); else reject(new Error('Upload failed. Check your connection and try again.')); };
    xhr.onerror = () => { signal.removeEventListener('abort',abort); reject(new Error('Upload failed. Check your connection and try again.')); };
    xhr.onabort = () => reject(new Error('Cancelled'));
    signal.addEventListener('abort',abort,{ once: true }); if (signal.aborted) { reject(new Error('Cancelled')); return; } xhr.send(blob);
  });
}
/** A file read only when its turn comes (a PDF shared to the iPad: one in memory at a time). Null: gone. */
export interface LazyFile { name: string; load(): Promise<File | null> }
type ImportItem = File | LazyFile;
/** What became of each file of a batch; `started` false when another import was already running. */
export interface ImportFileResult { name: string; ok: boolean; notebookId?: string; error?: string }
export interface ImportBatchResult { started: boolean; cancelled: boolean; results: ImportFileResult[] }
/** `onCommitted`: called once a file's notebook is saved (the share inbox forgets that file then). */
export interface ImportHooks { onCommitted?(index: number, notebookId: string): void | Promise<void> }
/** Lets the library start an import from a drop anywhere on the page, onto a folder, or from the header Import button. */
export interface PdfImportHandle { importFiles(files: ImportItem[], folderId: string, asBook?: boolean, hooks?: ImportHooks): Promise<ImportBatchResult>; open(): void }
/** Whether a drag carries files from outside (not a card being moved inside the library). */
const isEpub = (file: File) => /\.epub$/i.test(file.name) || file.type === 'application/epub+zip';
export const dragHasFiles = (e: { dataTransfer: DataTransfer }) => e.dataTransfer.types.includes('Files');

// Imports outlive the library: they run here, at module level, not in the component, so going to
// a notebook or Settings while a book is read or a PDF uploads doesn't cancel it. The box shows
// the import in progress whenever it's on screen again.
/** `asBook`: imported onto the Books shelf (PDFs get the notes margin); EPUBs always go there. */
/** `preview`: show what each file becomes before it's saved, even when nothing is lost (FT-016). */
/** `slides`: how a PDF's go on the page (missing: across it); a book's keep its margin. */
interface ImportOptions { local: boolean; asBook: boolean; preview?: boolean; slides?: SlidesChoice }
/** `progress`: 0–100 through the current phase (pages read, then bytes uploaded). `preview`: the PDF's first page, drawn as soon as it opens. */
interface ImportState { busy: boolean; status: string; problems: string[]; progress: number; preview?: string }
let state: ImportState = { busy: false, status: '', problems: [], progress: 0 };
/** The first page as a small picture, so a long import shows its document at once (performance plan 2.3). */
async function firstPagePreview(doc: import('pdfjs-dist').PDFDocumentProxy, signal: AbortSignal): Promise<string | undefined> {
  try {
    const page = await doc.getPage(1); signal.throwIfAborted();
    const base = page.getViewport({ scale: 1 }), viewport = page.getViewport({ scale: 96 / base.width });
    const canvas = document.createElement('canvas'); canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, canvasContext: canvas.getContext('2d')!, viewport }).promise;
    page.cleanup();
    return canvas.toDataURL('image/jpeg', 0.7);
  } catch { return undefined; }
}
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => void listeners.delete(fn); };
const set = (patch: Partial<ImportState>) => { state = { ...state, ...patch }; listeners.forEach((fn) => fn()); };
let cancel: AbortController | null = null;
/** Whether an import is running (a new batch would not start). */
export const importBusy = () => cancel !== null;
/** Resolves once no import is running. */
export function whenImportIdle(): Promise<void> {
  if (!cancel) return Promise.resolve();
  return new Promise((resolve) => {
    const off = subscribe(() => { if (!state.busy && !cancel) { off(); resolve(); } });
  });
}
/** How the import box on screen opens a notebook; null while it isn't (the library was left). */
let opener: ((id: string) => void) | null = null;
/** How the import box on screen asks about a conversion before it's saved (FT-016); null while it isn't. */
let confirmer: ((r: ConversionReport) => Promise<boolean>) | null = null;
/** A file the user chose not to import at its preview: nothing of it was written or uploaded. */
class DeclinedAtPreview extends Error { constructor() { super('Not imported: cancelled at the preview.'); } }
/**
 * Before anything is written or uploaded: when the conversion loses something (or a preview was
 * asked for), shows it and waits. Away from the library nobody can answer, so the import goes on as
 * before and its notice says what was lost.
 */
async function checkConversion(report: ConversionReport, options: ImportOptions, signal: AbortSignal, say: (s: string) => void) {
  if ((!report.issues.length && !options.preview) || !confirmer) return false;
  say('Check the preview to go on…');
  const ok = await new Promise<boolean>((resolve, reject) => {
    const abort = () => reject(new Error('Cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    confirmer!(report).then((v) => { signal.removeEventListener('abort', abort); resolve(v); }, reject);
  });
  if (!ok) throw new DeclinedAtPreview();
  return true;
}

/** Imports one EPUB as a book on the shelf (never in a folder): its text and pictures become the sections, so nothing is uploaded. */
async function importBook(file: File, signal: AbortSignal, say: (s: string) => void, options: ImportOptions) {
  const { bookSections, MAX_EPUB_BYTES, parseEpub } = await import('@/lib/epub');
  if (file.size > MAX_EPUB_BYTES) throw new Error('Choose an EPUB up to 100 MiB.');
  say('Reading the book…');
  const bytes = new Uint8Array(await file.arrayBuffer()); signal.throwIfAborted();
  const book = await parseEpub(bytes, async (b, mime) => (await encodeImage(new Blob([b as BlobPart], { type: mime })))?.src ?? null);
  const cover = book.cover ? await encodeCover(new Blob([book.cover.bytes as BlobPart], { type: book.cover.mime })) : null;
  signal.throwIfAborted();
  const seen = await checkConversion(bookReport(file.name, book), options, signal, say);
  say('Saving the book…');
  const id = await createNotebook(book.title, bookSections(book), book.author ? `by ${book.author}` : undefined, undefined, nanoid(), undefined, { format: 'epub', companion: true, reached: 0, shelf: true, ...(book.author ? { author: book.author } : {}), ...(cover ? { cover } : {}) });
  // Imported, but not all of it as in the book: say so, without stopping the import.
  if (book.warnings?.length && !seen) showNotice({ tone: 'done', message: `“${book.title}”: ${book.warnings.join(' ')}`, href: `/notebook?id=${id}`, action: 'Open' });
  return id;
}
/** Imports one PDF as a notebook and returns its id. `say` prefixes progress with the file's place in the queue. */
async function importOne(file: File, signal: AbortSignal, say: (s: string) => void, into: string, options: ImportOptions) {
  const { local, asBook } = options;
  if (isHtmlFile(file)) return importPage(file, signal, say, into, options);
  if (isEpub(file) || epubSignature(new Uint8Array(await file.slice(0,4).arrayBuffer()))) return importBook(file,signal,say,options);
  let remoteId = '', committed = false;
  try {
    if (file.size > MAX_PDF_BYTES || !pdfSignature(new Uint8Array(await file.slice(0,5).arrayBuffer()))) throw new Error('Choose a PDF up to 100 MiB.');
    if (!local && !navigator.onLine) throw new Error('Offline. Choose Local only or reconnect.');
    say('Reading PDF pages…');
    const bytes = await file.arrayBuffer();
    const rawBytes = new Uint8Array(bytes);
    signal.throwIfAborted();
    let sha256: string;
    let pages: { width: number; height: number; text: string }[];
    const nativePdf = await nativeExtractPdf(rawBytes, { includePreview: true, signal });
    if (nativePdf) {
      if (nativePdf.pages.length > 2000) throw new Error('Maximum 2000 pages.');
      sha256 = nativePdf.sha256;
      pages = nativePdf.pages;
      if (nativePdf.preview && !signal.aborted) set({ preview: nativePdf.preview });
      set({ progress: 100 });
    } else {
      sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
      const engine = await pdfEngine(); signal.throwIfAborted();
      const loading = engine.getDocument(pdfDocumentOptions(rawBytes));
      const abortRead = () => { void loading.destroy(); }; signal.addEventListener('abort', abortRead, { once: true });
      pages = [];
      try {
        const doc = await loading.promise;
        if (doc.numPages > 2000) throw new Error('Maximum 2000 pages.');
        if (doc.numPages > 1) void firstPagePreview(doc, signal).then(preview => { if (preview && !signal.aborted) set({ preview }); });
        for (let i = 1; i <= doc.numPages; i++) {
          signal.throwIfAborted(); const p = await doc.getPage(i), v = p.getViewport({ scale: 1 }), text = await p.getTextContent();
          pages.push({ width: v.width, height: v.height, text: text.items.map(x => 'str' in x ? x.str + (x.hasEOL ? '\n' : ' ') : '').join('').replace(/\0/g, '').toWellFormed() }); p.cleanup();
          say(`Reading page ${i} of ${doc.numPages}…`); set({ progress: Math.round(100 * i / doc.numPages) });
        }
      } finally { signal.removeEventListener('abort', abortRead); await loading.destroy(); }
    }
    const notebookId = nanoid(); let documentId = `local-${nanoid()}`;
    // Validate geometry before uploading any bytes.
    const margin = asBook ? READING_MARGIN : undefined;
    pdfSections(documentId,file.name,pages,margin,options.slides);
    await checkConversion(pdfReport(file.name, pages), options, signal, say);
    if (!local) {
      say(`Uploading PDF: ${mb(0, file.size)}`); set({ progress: 0 });
      // Let creation finish even after cancel so its upload id is available for cleanup.
      const upload = await api({ action: 'create', notebookId, name: file.name, size: file.size, pageCount: pages.length, sha256 });
      remoteId = documentId = upload.id;
      for (let i=0;i<upload.urls.length;i++) { signal.throwIfAborted(); await put(upload.urls[i],file.slice(i*PDF_PART_BYTES,(i+1)*PDF_PART_BYTES),signal,n => { const sent = Math.min(file.size, i*PDF_PART_BYTES+n); set({ progress: Math.round(100*sent/file.size) }); say(`Uploading PDF: ${mb(sent, file.size)}`); }); }
      signal.throwIfAborted(); await api({ action: 'complete', id: documentId },signal);
    }
    signal.throwIfAborted(); say('Saving notebook…'); set({ progress: 100 });
    await cachePdf(documentId,file);
    await createNotebook(file.name.replace(/\.pdf$/i,''),pdfSections(documentId,file.name,pages,margin,options.slides),local ? 'PDF stored on this device only.' : undefined,undefined,notebookId,asBook ? undefined : into || undefined,asBook ? { format: 'pdf', companion: true, reached: 0, shelf: true } : undefined);
    committed = true; return notebookId;
  } finally { if (remoteId && !committed) await api({ action: 'abort', id: remoteId }).catch(() => {}); }
}
/** A padSync HTML page (src/lib/html-page.ts): one section per concept, the page beside the pad. */
async function importPage(file: File, signal: AbortSignal, say: (s: string) => void, into: string, options: ImportOptions) {
  say('Reading page…');
  const { parseHtmlPage } = await import('@/lib/html-page');
  const page = parseHtmlPage(await file.text(), file.name);
  await checkConversion(htmlReport(file.name, page), options, signal, say);
  say('Saving notebook…');
  return createNotebook(page.title, page.sections, page.warnings.join(' ') || undefined, undefined, undefined, into || undefined);
}
/**
 * Imports `list` into the folder `into`; a second batch while one runs is not started (the box says
 * it's busy, and the result says so). Each file's `onCommitted` runs once its notebook is saved.
 */
export async function runImport(list: FileList | ImportItem[] | null | undefined, into: string, options: ImportOptions, hooks: ImportHooks = {}): Promise<ImportBatchResult> {
  const files = Array.from(list ?? []);
  if (!files.length || cancel) return { started: false, cancelled: false, results: [] };
  const controller = new AbortController(); cancel = controller; const signal = controller.signal;
  set({ busy: true, problems: [] });
  const made: string[] = [], errors: { name: string; error: string }[] = [];
  const results: ImportFileResult[] = [];
  try {
    for (const [n,item] of files.entries()) {
      if (signal.aborted) break;
      set({ progress: 0, preview: undefined });
      const say = files.length === 1 ? (s: string) => set({ status: s }) : (s: string) => set({ status: `${item.name} (${n+1} of ${files.length}): ${s}` });
      try {
        const file = item instanceof File ? item : await item.load();
        if (!file) throw new Error('It is no longer waiting to be imported.');
        const id = await importOne(file,signal,say,into,options);
        made.push(id);
        results.push({ name: item.name, ok: true, notebookId: id });
        await hooks.onCommitted?.(n, id);
      } catch(e) {
        if (signal.aborted) break;
        const error = e instanceof Error ? e.message : 'Import failed.';
        errors.push({ name: item.name, error });
        results.push({ name: item.name, ok: false, error });
      }
    }
  } finally { cancel = null; set({ busy: false, preview: undefined }); }
  const result: ImportBatchResult = { started: true, cancelled: signal.aborted, results };
  report(files, made, errors, signal, options);
  return result;
}

function report(files: ImportItem[], made: string[], errors: { name: string; error: string }[], signal: AbortSignal, options: ImportOptions) {
  // One PDF opens straight away; a batch stays in the library so all the new notebooks are in view.
  // Away from the library (it went on without you), a notice offers it instead of taking you there.
  if (files.length === 1 && made.length === 1) {
    if (opener) { set({ status: 'Saving notebook…' }); opener(made[0]); return; }
    set({ status: '' });
    showNotice({ tone: 'done', message: `Imported “${files[0].name.replace(/\.(pdf|epub|x?html?)$/i,'')}”`, href: `/notebook?id=${made[0]}`, action: 'Open' });
    return;
  }
  const noun = options.asBook ? 'book' : 'notebook';
  const done = made.length ? `Imported ${made.length} ${made.length === 1 ? noun : `${noun}s`}.` : '';
  if (signal.aborted) set({ status: `Import cancelled.${done ? ` ${done}` : ''}` });
  else if (files.length === 1) set({ status: errors[0]?.error ?? 'Import failed.' });
  else set({ status: errors.length ? `${done} ${errors.length} could not be imported:`.trim() : done, problems: errors.map(f => `${f.name}: ${f.error}`) });
  if (!opener && !signal.aborted) showNotice({ tone: errors.length ? 'error' : 'done', message: files.length === 1 ? `Couldn't import “${files[0].name}”: ${errors[0]?.error ?? 'Import failed.'}` : `${done} ${errors.length ? `${errors.length} could not be imported.` : ''}`.trim(), href: '/', action: 'Library' });
}

/** `inline`: full dropzone card (shown when the library is empty); when false, only active import status/errors and the on-demand Import dialog render. */
export default function PdfImport({ folderId, inline = true, books = false, ref }: { folderId?: string; inline?: boolean; books?: boolean; ref?: Ref<PdfImportHandle> }) {
  const navigate = useNavigate();
  const { busy, status, problems, progress, preview: firstPage } = useSyncExternalStore(subscribe, () => state, () => state);
  const [local,setLocal] = useState(false), [offline,setOffline] = useState(false), [over,setOver] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [preview, setPreview] = useState(false);
  const [slides, setSlides] = useState(lastSlides);
  const chooseSlides = (c: SlidesChoice) => { setSlides(c); keepSlides(c); };
  const [retry, setRetry] = useState<{ file: ImportItem; into: string; book: boolean }[]>([]);
  const [asking, setAsking] = useState<{ report: ConversionReport; answer: (ok: boolean) => void } | null>(null);
  useEffect(() => {
    let open: ((ok: boolean) => void) | null = null;
    confirmer = (report) => new Promise<boolean>((resolve) => {
      open = (ok) => { open = null; setAsking(null); resolve(ok); };
      setAsking({ report, answer: open });
    });
    // Leaving the library while it asks: nothing is saved (the share inbox keeps the file).
    return () => { confirmer = null; open?.(false); };
  }, []);
  useEffect(() => { opener = (id) => navigate(`/notebook?id=${id}`); return () => { opener = null; }; }, [navigate]);
  useEffect(() => { const update = () => setOffline(!navigator.onLine); update(); window.addEventListener('online',update); window.addEventListener('offline',update); return () => { window.removeEventListener('online',update); window.removeEventListener('offline',update); }; },[]);
  // On the Books shelf every file is a book; elsewhere PDFs are notebooks and EPUBs still go to Books.
  const run = (list: FileList | ImportItem[] | null | undefined, into = folderId ?? '', asBook = books, hooks?: ImportHooks, retrying = false) => {
    setDialogOpen(false);
    const items = Array.from(list ?? []);
    return runImport(items, into, { local, asBook, preview, slides }, hooks).then(result => {
      if (result.started) {
        const failures = result.results.flatMap((r, i) => !r.ok && items[i] && r.error !== "Not imported: cancelled at the preview." ? [{ file: items[i], into, book: asBook }] : []);
        setRetry(old => retrying ? [...old.filter(item => item.file !== items[0]), ...failures] : failures);
      }
      return result;
    });
  };
  useImperativeHandle(ref, () => ({ importFiles: (files, into, asBook, hooks) => run(files, into, asBook, hooks), open: () => setDialogOpen(true) }));
  const previewDialog = asking && <FidelityPreviewDialog report={asking.report} onCancel={() => asking.answer(false)} onContinue={() => asking.answer(true)} />;
  const previewToggle = (
    <label className="flex min-h-8 cursor-pointer items-center gap-2.5 pointer-coarse:min-h-11" title="Show each file's pages and anything that won't come through before it's saved">
      <input type="checkbox" checked={preview} disabled={busy} onChange={e => setPreview(e.target.checked)} />
      <span>Preview before importing <span className="text-xs text-slate-500">(files that lose something always show it)</span></span>
    </label>
  );
  const failed = !busy && !!status && status !== 'Saving notebook…' && !status.startsWith('Imported');
  const about = 'Drop PDFs or padSync HTML pages here; each becomes a notebook. Each PDF page becomes a notebook page; an HTML page sits beside the pad. EPUBs go to Books. Up to 100 MiB each.';
  const accept = books ? 'application/epub+zip,.epub,application/pdf,.pdf' : 'application/pdf,.pdf,application/epub+zip,.epub,text/html,.html,.htm';
  const noun = books ? 'books' : 'PDFs, books or pages';
  const statusBlock = (busy || status || retry.length > 0 || (inline && offline)) && (
    <div className={inline ? 'w-full space-y-2 border-t border-slate-100 pt-3' : 'mb-5 rounded-2xl border border-slate-200 bg-white p-3.5 shadow-card space-y-2'}>
      {offline && <p className="text-sm text-amber-700">Offline — local import is available.</p>}
      {busy && <div className="flex items-center gap-3">
        {firstPage && <img src={firstPage} alt="First page" data-import-preview className="h-16 w-auto shrink-0 rounded border border-slate-200 bg-white shadow-card" />}
        <ProgressBar value={progress / 100} label="PDF import progress" onCancel={() => cancel?.abort()} />
      </div>}
      <div className="flex items-start gap-2">
        <p role="status" className={`min-w-0 flex-1 break-words text-sm ${failed ? 'text-rose-700' : 'text-slate-600'}`}>{status}</p>
        {!inline && !busy && (status || problems.length > 0) && (
          <button type="button" aria-label="Dismiss import status" onClick={() => set({ status: '', problems: [] })} className="icon-btn h-7 w-7 shrink-0 pointer-coarse:h-11 pointer-coarse:w-11">
            <Icon name="x" />
          </button>
        )}
      </div>
      {!busy && retry.map(({ file, into, book }, index) => <button type="button" key={index} className="btn btn-secondary btn-sm"
        onClick={() => void run([file], into, book, undefined, true)}>Retry {file.name}</button>)}
      {!busy && !!problems.length && <ul className="list-disc space-y-0.5 break-words pl-5 text-sm text-rose-700">{problems.map((p,i) => <li key={i}>{p}</li>)}</ul>}
    </div>
  );

  if (!inline) {
    return <>
      {statusBlock}
      {sheetOpen && <Suspense fallback={null}><ProblemSheetImport folderId={folderId || undefined} local={local || offline} onClose={() => setSheetOpen(false)} onOpen={(id) => navigate(`/notebook?id=${id}`)} /></Suspense>}
      {previewDialog}
      {dialogOpen && (
        <Dialog title={`Import ${noun}`} onClose={() => setDialogOpen(false)} onSubmit={() => {}}>
          <div
            data-over={over}
            className="dropzone mt-4 flex flex-col items-center gap-3 p-5 text-center"
            onDragOver={e => { if (!dragHasFiles(e)) return; e.preventDefault(); e.stopPropagation(); if (!busy) setOver(true); }}
            onDragLeave={() => setOver(false)}
            onDrop={e => { if (!dragHasFiles(e)) return; e.preventDefault(); e.stopPropagation(); setOver(false); if (!busy) void run(e.dataTransfer.files); }}
          >
            <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-brand-50 text-lg text-brand-700"><Icon name="import" /></span>
            <p className="text-sm text-slate-600">{books ? 'Drop EPUBs, or PDFs to read as books, here — or anywhere on the shelf.' : 'Drop PDFs, EPUBs or padSync HTML pages here — or anywhere on the library.'}</p>
            <label className={`btn btn-primary ${busy ? 'pointer-events-none opacity-50' : ''}`}>
              <Icon name="import" />Choose files
              <input aria-label={`Import ${noun}`} type="file" accept={accept} multiple disabled={busy} className="sr-only" onChange={e => { void run(e.target.files && Array.from(e.target.files)); e.target.value = ''; }} />
            </label>
          </div>
          {!books && <div className="mt-4"><SlidesPicker value={slides} disabled={busy} onChange={chooseSlides} /></div>}
          <div className="mt-4 space-y-2 text-sm text-slate-700">
            {books && <p className="text-xs text-slate-500">Each book gets a notes margin beside the text and the reading companion.</p>}
            <label className="flex min-h-8 cursor-pointer items-center gap-2.5 pointer-coarse:min-h-11" title="The PDF stays on this device and is not uploaded">
              <input type="checkbox" checked={local} disabled={busy} onChange={e => setLocal(e.target.checked)} />
              <span>Local only <span className="text-xs text-slate-500">(keep the PDF on this device)</span></span>
            </label>
            {previewToggle}
          </div>
          {!books && (
            <div className="mt-4 rounded-xl border border-slate-200 p-3 text-sm">
              <p className="font-medium text-slate-800">A tutorial or problem sheet?</p>
              <p className="text-xs text-slate-500">Each question gets a page with room to work, its solution hidden until you reveal it.</p>
              <button type="button" className="btn btn-secondary btn-sm mt-2" disabled={busy} onClick={() => { setDialogOpen(false); setSheetOpen(true); }}>Import as problem sheet…</button>
            </div>
          )}
          {offline && <p className="mt-3 text-sm text-amber-700">Offline — local import is available.</p>}
          <div className="mt-5 flex justify-end">
            <button type="button" onClick={() => setDialogOpen(false)} className="btn btn-secondary">Close</button>
          </div>
        </Dialog>
      )}
    </>;
  }

  return <div id="pdf-import" data-over={over} className="dropzone flex flex-wrap items-center gap-x-4 gap-y-3 p-4 sm:p-5"
    onDragOver={e => { if (!dragHasFiles(e)) return; e.preventDefault(); e.stopPropagation(); if (!busy) setOver(true); }} onDragLeave={() => setOver(false)}
    onDrop={e => { if (!dragHasFiles(e)) return; e.preventDefault(); e.stopPropagation(); setOver(false); if (!busy) void run(e.dataTransfer.files); }}>
    <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-brand-50 text-lg text-brand-700"><Icon name="import" /></span>
    <div className="min-w-0 flex-1 basis-56">
      <p className="font-medium text-slate-900">Import {noun}</p>
      <p className="text-sm text-slate-500">{about}</p>
    </div>
    {/* Beside the text when there's room, else under it: the options in one row, then the buttons. */}
    <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
      <div className="flex items-center gap-4 text-sm text-slate-600">
        <label className="flex items-center gap-2" title="The PDF stays on this device and is not uploaded">
          <input type="checkbox" checked={local} disabled={busy} onChange={e => setLocal(e.target.checked)} /> Local only
        </label>
        <label className="flex items-center gap-2" title="Show each file's pages and anything that won't come through before it's saved">
          <input type="checkbox" checked={preview} disabled={busy} onChange={e => setPreview(e.target.checked)} /> Preview first
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <label className={`btn btn-secondary ${busy ? 'pointer-events-none opacity-50' : ''}`}>
          <Icon name="import" />Choose files
          <input aria-label={`Import ${noun}`} type="file" accept={accept} multiple disabled={busy} className="sr-only" onChange={e => { void run(e.target.files && Array.from(e.target.files)); e.target.value = ''; }} />
        </label>
        {!books && <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setSheetOpen(true)} title="Each question gets a page with room to work, its solution hidden until you reveal it">Import as problem sheet…</button>}
      </div>
    </div>
    {!books && <div className="w-full border-t border-slate-100 pt-3"><SlidesPicker value={slides} disabled={busy} onChange={chooseSlides} /></div>}
    {statusBlock}
    {previewDialog}
    {sheetOpen && <Suspense fallback={null}><ProblemSheetImport folderId={folderId || undefined} local={local || offline} onClose={() => setSheetOpen(false)} onOpen={(id) => navigate(`/notebook?id=${id}`)} /></Suspense>}
  </div>;
}
