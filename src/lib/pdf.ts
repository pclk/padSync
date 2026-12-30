import { db, deviceKind, getMeta, setMeta } from './db';
import { pdfSignature, pdfWidth, type PdfPage } from './pdf-meta';
import { canUseMacNative, nativeCachePdf, nativeForgetPdf, nativeRenderPdfPage } from './mac-native';
import { registerDebugProbe } from './sync-debug';
import type { PDFDocumentProxy } from 'pdfjs-dist';

let engine: Promise<typeof import('pdfjs-dist')> | undefined;
export function pdfEngine() {
  return engine ??= import('pdfjs-dist').then(pdf => {
    pdf.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString();
    return pdf;
  });
}

/** True on desktop browsers / Mac app where worker rendering and ImageBitmap blitting are safe. */
export function isDesktopPdfHost(): boolean {
  return deviceKind() === 'desktop';
}

/** Options passed to pdfjs getDocument: keep worker rendering off only on iOS/iPadOS. */
export function pdfDocumentOptions(data: Uint8Array) {
  return isDesktopPdfHost() ? { data } : { data, disableWorkerRendering: true };
}

export const cachePdf = (id: string, blob: Blob) => setMeta(`pdf-bytes:${id}`, blob);

const documents = new Map<string, Promise<PDFDocumentProxy>>();
const nativeCaching = new Map<string, Promise<boolean>>();

/** Drops a deleted notebook's PDF from this device: cached bytes, open document, native cache and rasters. */
export async function forgetPdf(id: string) {
  void documents.get(id)?.then(doc => doc.loadingTask.destroy()).catch(() => {});
  documents.delete(id);
  nativeCaching.delete(id);
  nativeForgetPdf(id);
  for (const key of [...renders.keys()]) if (key.startsWith(`${id}:`)) renders.delete(key);
  for (const key of [...bitmaps.keys()]) {
    if (key.startsWith(`${id}:`)) {
      bitmaps.get(key)?.bitmap.close();
      bitmaps.delete(key);
    }
  }
  for (const key of [...thumbs.keys()]) {
    if (key.startsWith(`${id}:`)) {
      void thumbs.get(key)!.then(url => url && URL.revokeObjectURL(url));
      thumbs.delete(key);
    }
  }
  await db.meta.delete(`pdf-bytes:${id}`);
}

/** Asks the server to remove stored PDFs no notebook can reach (deleted elsewhere, abandoned uploads). */
export function sweepStoredPdfs() {
  return fetch('/api/pdfs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'sweep' }) }).then(() => {}, () => {});
}

/** Whether the server has a PDF; true when it can't say, so a new version isn't kept off it by mistake. */
export async function pdfOnServer(id: string, signal?: AbortSignal): Promise<boolean> {
  if (!id.startsWith('local-')) return true;
  const res = await fetch(`/api/pdfs?id=${encodeURIComponent(id)}`, { cache: 'no-store', signal });
  return res.status !== 404;
}

/** Downloads a stored PDF, checks it (size, signature, SHA-256) and keeps it on this device. */
export async function downloadPdf(id: string, signal?: AbortSignal, onBytes?: (loaded: number, total: number) => void): Promise<Blob> {
  const res = await fetch(`/api/pdfs?id=${encodeURIComponent(id)}`, { cache: 'no-store', signal });
  const data = await res.json();
  // Imported on one device, which may send it later under this same id (the Mac app's MacPDFUploads).
  if (res.status === 404 && id.startsWith('local-')) throw new Error('This PDF is only on the device that imported it');
  if (!res.ok) throw new Error(data.error || 'PDF unavailable');
  const download = await fetch(data.url, { signal });
  if (!download.ok) throw new Error('PDF download failed');
  const blob = onBytes && download.body ? await readWithProgress(download.body, data.size, onBytes) : await download.blob();
  const bytes = await blob.arrayBuffer();
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
  if (blob.size !== data.size || !pdfSignature(new Uint8Array(bytes)) || hash !== data.sha256) throw new Error('PDF integrity check failed');
  await cachePdf(id, blob);
  return blob;
}

/** A body read in chunks, saying how much has arrived (`total` is the stored size), so a big PDF never looks stuck. */
async function readWithProgress(body: ReadableStream<Uint8Array>, total: number, onBytes: (loaded: number, total: number) => void): Promise<Blob> {
  const reader = body.getReader(), chunks: Uint8Array[] = [];
  let loaded = 0, said = 0;
  onBytes(0, total);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    // At most every 256 KiB, so a fast connection doesn't re-render per chunk.
    if (loaded - said >= 262_144 || loaded >= total) { said = loaded; onBytes(loaded, total); }
  }
  return new Blob(chunks as BlobPart[], { type: 'application/pdf' });
}

/** Whether this device keeps these PDFs' bytes. */
export async function storedPdfs(ids: string[]): Promise<Set<string>> {
  const keys = await db.meta.where('key').anyOf(ids.map(id => `pdf-bytes:${id}`)).primaryKeys();
  return new Set(keys.map(k => String(k).slice('pdf-bytes:'.length)));
}

/** Fetches the stored PDF bytes (downloading once if missing). */
export async function loadPdfBlob(id: string, signal?: AbortSignal): Promise<Blob> {
  return (await getMeta<Blob>(`pdf-bytes:${id}`)) ?? (await downloadPdf(id, signal));
}

/** Ensures a PDF document's bytes are cached in the Mac app's native PDFKit pool. */
export function ensureNativePdfCached(id: string, signal?: AbortSignal): Promise<boolean> {
  if (!canUseMacNative()) return Promise.resolve(false);
  let task = nativeCaching.get(id);
  if (!task) {
    task = (async () => {
      const blob = await loadPdfBlob(id, signal);
      return nativeCachePdf(id, new Uint8Array(await blob.arrayBuffer()), signal);
    })();
    task.catch(() => nativeCaching.delete(id));
    nativeCaching.set(id, task);
  }
  return task;
}

export async function openPdf(id: string) {
  let task = documents.get(id);
  if (!task) {
    task = (async () => {
      const blob = await loadPdfBlob(id);
      return (await pdfEngine()).getDocument(pdfDocumentOptions(new Uint8Array(await blob.arrayBuffer()))).promise;
    })();
    // Evict idle workers when moving between notebooks.
    if (documents.size >= 2) {
      const oldest = documents.keys().next().value!;
      const stale = documents.get(oldest)!;
      documents.delete(oldest);
      void stale.then(doc => doc.loadingTask.destroy()).catch(() => {});
    }
    documents.set(id, task);
    task.catch(() => documents.delete(id));
  }
  return task;
}

// iOS Safari refuses canvases above ~16.7 MP; stay under it even for tall pages.
const MAX_RASTER_PIXELS = 16_000_000;
/** Device pixels per CSS pixel for a page: the screen's density (≤ 2), in quarter steps so the cache stays small. */
export function rasterScale(page: Pick<PdfPage, 'height' | 'width'>, density = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1) {
  const fit = Math.sqrt(MAX_RASTER_PIXELS / (pdfWidth(page) * page.height));
  return Math.max(0.25, Math.floor(Math.min(density, 2, fit) * 4) / 4);
}

// By the picture's width in pixels, not its scale: a slide can go from the left half of its page to
// the whole width, and the smaller picture must not stand for the larger one.
export const rasterKey = (page: PdfPage, scale: number) => `${page.documentId}:${page.page}:${Math.round(scale * pdfWidth(page))}`;

// Bounded concurrency limiter: 2 concurrent PDF renders on desktop, strictly serial (1) on iOS/iPadOS.
let activeRenders = 0;
const renderWaiters: (() => void)[] = [];
function renderConcurrency(): number {
  return isDesktopPdfHost() ? 2 : 1;
}
async function withRenderSlot<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  while (activeRenders >= renderConcurrency()) {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = renderWaiters.indexOf(wake);
        if (idx >= 0) renderWaiters.splice(idx, 1);
        reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      const wake = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      renderWaiters.push(wake);
    });
    signal?.throwIfAborted();
  }
  activeRenders++;
  try {
    return await fn();
  } finally {
    activeRenders--;
    renderWaiters.shift()?.();
  }
}

// An LRU of compressed rasters (Blob), shared by mobile viewport and Blob callers.
const renders = new Map<string, Blob>();
const RENDER_BUDGET = 48 * 1024 * 1024;

// An LRU of GPU-ready ImageBitmaps on desktop: skips PNG toBlob compression & <img> decode completely.
interface CachedBitmap { bitmap: ImageBitmap; bytes: number }
const bitmaps = new Map<string, CachedBitmap>();
const BITMAP_BUDGET = 96 * 1024 * 1024;

registerDebugProbe('PDF cache', () => ({
  openDocuments: documents.size,
  cachedRasters: renders.size,
  rasterMB: Math.round([...renders.values()].reduce((a, b) => a + b.size, 0) / 10485.76) / 100,
  cachedBitmaps: bitmaps.size,
  bitmapMB: Math.round([...bitmaps.values()].reduce((a, b) => a + b.bytes, 0) / 10485.76) / 100,
}));

function remember(key: string, blob: Blob) {
  renders.set(key, blob);
  let total = 0;
  for (const b of renders.values()) total += b.size;
  for (const [k, b] of renders) {
    if (total <= RENDER_BUDGET || renders.size <= 1) break;
    renders.delete(k);
    total -= b.size;
  }
}

function rememberBitmap(key: string, bitmap: ImageBitmap) {
  const prev = bitmaps.get(key);
  if (prev && prev.bitmap !== bitmap) prev.bitmap.close();
  const bytes = Math.max(1, bitmap.width * bitmap.height * 4);
  bitmaps.set(key, { bitmap, bytes });
  let total = 0;
  for (const b of bitmaps.values()) total += b.bytes;
  for (const [k, entry] of bitmaps) {
    if (total <= BITMAP_BUDGET || bitmaps.size <= 1) break;
    if (k === key) continue;
    entry.bitmap.close();
    bitmaps.delete(k);
    total -= entry.bytes;
  }
}

/** Any raster of the page already cached, sharpest first, to show while the wanted one renders. */
export function cachedPdfRaster(page: PdfPage): Blob | null {
  let best: Blob | null = null, bestWidth = 0;
  for (const [key, blob] of renders) {
    const at = key.lastIndexOf(':');
    if (key.slice(0, at) !== `${page.documentId}:${page.page}`) continue;
    const width = Number(key.slice(at + 1));
    if (width > bestWidth) { best = blob; bestWidth = width; }
  }
  return best;
}

/** Any GPU-ready ImageBitmap of the page already cached, sharpest first. */
export function cachedPdfBitmap(page: PdfPage): ImageBitmap | null {
  let best: ImageBitmap | null = null, bestWidth = 0;
  for (const [key, entry] of bitmaps) {
    const at = key.lastIndexOf(':');
    if (key.slice(0, at) !== `${page.documentId}:${page.page}`) continue;
    const width = Number(key.slice(at + 1));
    if (width > bestWidth) { best = entry.bitmap; bestWidth = width; }
  }
  return best;
}

/** True when this host should render PDF backgrounds through direct ImageBitmap blitting. */
export function canUsePdfBitmap(): boolean {
  return isDesktopPdfHost() && typeof createImageBitmap === 'function';
}

async function renderPageToCanvas(page: PdfPage, scale: number, signal?: AbortSignal): Promise<HTMLCanvasElement> {
  const doc = await openPdf(page.documentId);
  signal?.throwIfAborted();
  const p = await doc.getPage(page.page);
  const viewport = p.getViewport({ scale: scale * pdfWidth(page) / p.getViewport({ scale: 1 }).width });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  try {
    await p.render({ canvas, canvasContext: canvas.getContext('2d')!, viewport }).promise;
    return canvas;
  } catch (err) {
    canvas.width = 0;
    canvas.height = 0;
    throw err;
  } finally {
    p.cleanup();
  }
}

/**
 * Renders a PDF page directly to a cached ImageBitmap on desktop:
 * - Inside padSync.app: uses native PDFKit via padsyncMacNative when available.
 * - In desktop browsers: uses pdf.js worker + createImageBitmap(canvas), avoiding PNG compression.
 */
export function pdfBitmap(page: PdfPage, density?: number, signal?: AbortSignal): Promise<ImageBitmap> {
  const scale = rasterScale(page, density);
  const key = rasterKey(page, scale);
  const cached = bitmaps.get(key);
  if (cached) {
    bitmaps.delete(key);
    bitmaps.set(key, cached);
    return Promise.resolve(cached.bitmap);
  }
  return withRenderSlot(signal, async () => {
    const existing = bitmaps.get(key);
    if (existing) return existing.bitmap;
    signal?.throwIfAborted();
    if (canUseMacNative()) {
      const ok = await ensureNativePdfCached(page.documentId, signal).catch(() => false);
      if (ok) {
        const rendered = await nativeRenderPdfPage(page.documentId, page.page, pdfWidth(page), page.height, scale, signal);
        if (rendered) {
          const blob = new Blob([rendered.bytes.buffer as ArrayBuffer], { type: rendered.mime });
          const bmp = await createImageBitmap(blob);
          rememberBitmap(key, bmp);
          return bmp;
        }
      }
    }
    const canvas = await renderPageToCanvas(page, scale, signal);
    try {
      const bmp = await createImageBitmap(canvas);
      rememberBitmap(key, bmp);
      return bmp;
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  });
}

/**
 * Renders a PDF page as a cached Blob (used on iOS/iPadOS and by Blob-expecting callers).
 * Requests whose `signal` aborts before their slot are skipped cleanly.
 */
export function pdfRaster(page: PdfPage, density?: number, signal?: AbortSignal): Promise<Blob> {
  const scale = rasterScale(page, density);
  const key = rasterKey(page, scale);
  const cached = renders.get(key);
  if (cached) {
    renders.delete(key);
    renders.set(key, cached);
    return Promise.resolve(cached);
  }
  return withRenderSlot(signal, async () => {
    const existing = renders.get(key);
    if (existing) return existing;
    signal?.throwIfAborted();
    if (canUseMacNative()) {
      const ok = await ensureNativePdfCached(page.documentId, signal).catch(() => false);
      if (ok) {
        const rendered = await nativeRenderPdfPage(page.documentId, page.page, pdfWidth(page), page.height, scale, signal);
        if (rendered) {
          const blob = new Blob([rendered.bytes.buffer as ArrayBuffer], { type: rendered.mime });
          remember(key, blob);
          return blob;
        }
      }
    }
    const canvas = await renderPageToCanvas(page, scale, signal);
    try {
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob(b => (b ? resolve(b) : reject(new Error('PDF render failed'))), 'image/png'),
      );
      remember(key, blob);
      return blob;
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  });
}

export async function pdfImage(page: PdfPage, density?: number): Promise<CanvasImageSource> {
  if (canUsePdfBitmap()) {
    return pdfBitmap(page, density);
  }
  const url = URL.createObjectURL(await pdfRaster(page, density));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Library thumbnails: page rasters at a low density, kept as object URLs for the session.
const thumbs = new Map<string, Promise<string | null>>();
/**
 * A small raster of a PDF page for a library card, or null when this device has no copy of the
 * file (a thumbnail never downloads a whole PDF) or it fails to render.
 */
export function pdfThumbnail(page: PdfPage): Promise<string | null> {
  const key = rasterKey(page, 0.5);
  let job = thumbs.get(key);
  if (!job) {
    job = (async () => {
      if (!(await db.meta.where('key').equals(`pdf-bytes:${page.documentId}`).count())) return null;
      return URL.createObjectURL(await pdfRaster(page, 0.5));
    })().catch(() => null);
    // Misses are not remembered, so a PDF cached later (opening the notebook) gets its preview.
    void job.then((url) => { if (!url) thumbs.delete(key); });
    thumbs.set(key, job);
  }
  return job;
}
