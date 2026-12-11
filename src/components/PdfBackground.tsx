import { useEffect, useRef, useState } from 'react';
import { cachedPdfBitmap, cachedPdfRaster, canUsePdfBitmap, pdfBitmap, pdfRaster } from '@/lib/pdf';
import { pdfWidth, type PdfPage } from '@/lib/pdf-meta';
import { renderFlag } from '@/lib/render-flags';

/**
 * Device pixels per page pixel for the raster: what the zoom shows on screen, rounded up to a
 * quarter step (rasterScale's steps), between half and full screen density. Zoomed out, a
 * full-density decode (~30-39 MB a page on an iPad) for each of the pages in view runs Safari out
 * of memory; at 80% a page needs 1.75x, not 2x.
 */
export function pdfDensity(zoom: number, dpr: number, quarterSteps = renderFlag('quarterSteps')) {
  if (!quarterSteps) return dpr * (zoom <= 0.5 ? 0.5 : zoom <= 0.75 ? 0.75 : 1);
  return Math.min(dpr, Math.max(dpr / 2, Math.ceil(dpr * zoom * 4) / 4));
}

// A zoom or window resize changes the density many times in a row; each change would re-render
// every page in view. The current frame (stretched by CSS) stays until the zoom has settled.
const SETTLE_MS = 250;

export function PdfBackground({ page, zoom }: { page: PdfPage; zoom: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [url, setUrl] = useState('');
  const [hasBitmap, setHasBitmap] = useState(false);
  const [error, setError] = useState('');
  const [near, setNear] = useState(false);
  const shown = useRef('');
  const shownBitmap = useRef(false);
  const useBitmap = canUsePdfBitmap();
  const density = pdfDensity(zoom, typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1);
  const [settled, setSettled] = useState(density);

  useEffect(() => {
    if (density === settled) return;
    const timer = setTimeout(() => setSettled(density), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [density, settled]);

  // One observer for the page's lifetime, not one per zoom.
  useEffect(() => {
    const observer = new IntersectionObserver(entries => setNear(entries[0].isIntersecting), { rootMargin: '800px' });
    observer.observe(ref.current!);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const show = (next: string) => {
      URL.revokeObjectURL(shown.current);
      shown.current = next;
      setUrl(next);
    };
    const clearCanvas = () => {
      const c = canvasRef.current;
      if (c) { c.width = 0; c.height = 0; }
      shownBitmap.current = false;
      setHasBitmap(false);
    };

    if (!near) {
      if (useBitmap) clearCanvas();
      else show('');
      return;
    }

    const abort = new AbortController();

    if (useBitmap) {
      let sharp = false;
      const paint = (bmp: ImageBitmap, final: boolean) => {
        sharp ||= final;
        if (abort.signal.aborted || (sharp && !final)) return;
        const c = canvasRef.current;
        if (!c) return;
        if (c.width !== bmp.width || c.height !== bmp.height) {
          c.width = bmp.width;
          c.height = bmp.height;
        }
        const ctx = c.getContext('2d');
        if (!ctx) return;
        ctx.clearRect(0, 0, c.width, c.height);
        ctx.drawImage(bmp, 0, 0);
        shownBitmap.current = true;
        setHasBitmap(true);
        setError('');
      };
      const stand = shownBitmap.current ? null : cachedPdfBitmap(page);
      if (stand) paint(stand, false);
      pdfBitmap(page, settled, abort.signal).then(
        bmp => (bmp === stand ? undefined : paint(bmp, true)),
        e => { if (!abort.signal.aborted) setError(String(e.message)); },
      );
      return () => abort.abort();
    }

    // Mobile / fallback path: decode PNG Blob before swapping onto screen so Safari never flashes blank.
    let sharp = false;
    const swapIn = async (blob: Blob, final: boolean) => {
      sharp ||= final;
      const next = URL.createObjectURL(blob);
      const img = new Image();
      img.src = next;
      await img.decode().catch(() => {});
      if (abort.signal.aborted || (sharp && !final)) return URL.revokeObjectURL(next);
      show(next);
      setError('');
    };
    const stand = shown.current ? null : cachedPdfRaster(page);
    if (stand) void swapIn(stand, false);
    pdfRaster(page, settled, abort.signal).then(
      blob => (blob === stand ? undefined : swapIn(blob, true)),
      e => { if (!abort.signal.aborted) setError(String(e.message)); },
    );
    return () => abort.abort();
  }, [page, settled, near, useBitmap]);

  useEffect(() => () => URL.revokeObjectURL(shown.current), []);

  const width = pdfWidth(page);
  return (
    <div ref={ref} className="pointer-events-none absolute left-0 top-0" style={{ width, height: page.height }} data-pdf-background>
      {useBitmap ? (
        <>
          <canvas
            ref={canvasRef}
            aria-label={`${page.name}, page ${page.page}`}
            style={{ width, height: page.height, display: hasBitmap ? 'block' : 'none' }}
          />
          {!hasBitmap && <p role="status" className="p-6 text-slate-500">{error || `PDF page ${page.page} · loading when visible`}</p>}
        </>
      ) : url ? (
        <img src={url} alt={`${page.name}, page ${page.page}`} width={width} height={page.height} decoding="sync" />
      ) : (
        <p role="status" className="p-6 text-slate-500">{error || `PDF page ${page.page} · loading when visible`}</p>
      )}
    </div>
  );
}
