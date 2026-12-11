import { nanoid } from "nanoid";
import { cachePdf, pdfDocumentOptions, pdfEngine } from "./pdf";
import { nativeExtractPdf } from "./mac-native";
import { MAX_PDF_BYTES, PDF_PART_BYTES, pdfSignature } from "./pdf-meta";

// A revised PDF read and stored as an import would (src/components/PdfImport.tsx): its pages' text
// for matching (src/lib/pdf-migration.ts), then uploaded, kept in this browser and handed to the
// iPad app. Uploaded only once the plan is accepted, so cancelling leaves nothing behind.

export interface RevisedPdf { file: File; pages: { width: number; height: number; text: string }[]; sha256: string }

/** Progress through a long read or upload: `done` of `total` (pages, or bytes). */
export type Progress = (done: number, total: number) => void;

export async function readRevisedPdf(file: File, signal?: AbortSignal, onProgress?: Progress): Promise<RevisedPdf> {
  if (file.size > MAX_PDF_BYTES || !pdfSignature(new Uint8Array(await file.slice(0, 5).arrayBuffer()))) throw new Error("Choose a PDF up to 100 MiB.");
  const bytes = await file.arrayBuffer();
  const rawBytes = new Uint8Array(bytes);
  const nativePdf = await nativeExtractPdf(rawBytes, { signal });
  if (nativePdf) {
    onProgress?.(nativePdf.pages.length, nativePdf.pages.length);
    return { file, pages: nativePdf.pages, sha256: nativePdf.sha256 };
  }
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
  const doc = await (await pdfEngine()).getDocument(pdfDocumentOptions(rawBytes)).promise;
  try {
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      signal?.throwIfAborted();
      const p = await doc.getPage(i), v = p.getViewport({ scale: 1 }), t = await p.getTextContent();
      pages.push({ width: v.width, height: v.height, text: pageText(t.items) });
      p.cleanup();
      onProgress?.(i, doc.numPages);
    }
    return { file, pages, sha256 };
  } finally {
    await doc.loadingTask.destroy();
  }
}

type TextItem = { str: string; hasEOL?: boolean; transform?: number[]; width?: number; height?: number } | { type: string };

/**
 * A page's text from its items: a space between two only where there's a gap on the line (a
 * ligature such as "fi" or "fl" comes as an item of its own, inside a word), a line break where
 * the line ends.
 */
export function pageText(items: TextItem[]): string {
  let out = "";
  let prev: { x: number; y: number; h: number } | null = null;
  for (const x of items) {
    if (!("str" in x)) continue;
    const [, , , , tx, ty] = x.transform ?? [];
    if (prev && !/\s$/.test(out) && x.str && !/^\s/.test(x.str)) {
      const sameLine = ty !== undefined && Math.abs(ty - prev.y) < Math.max(prev.h, 1) * 0.5;
      const gap = tx !== undefined ? tx - prev.x : Infinity;
      if (!sameLine || gap > Math.max(prev.h, 1) * 0.15) out += " ";
    }
    out += x.str;
    if (x.hasEOL) { out += "\n"; prev = null; continue; }
    prev = tx !== undefined && ty !== undefined ? { x: tx + (x.width ?? 0), y: ty, h: x.height ?? 0 } : null;
    if (!prev) out += " ";
  }
  return out.replace(/\0/g, "");
}

async function api(body: unknown, signal?: AbortSignal) {
  const r = await fetch("/api/pdfs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || "PDF upload failed");
  return d;
}

/** Stores the revised PDF (uploaded unless `local`) and returns its document id. */
export async function storeRevisedPdf(r: RevisedPdf, notebookId: string, o: { local?: boolean; signal?: AbortSignal; onProgress?: Progress } = {}): Promise<string> {
  let id = `local-${nanoid()}`;
  if (!o.local) {
    const up = await api({ action: "create", notebookId, name: r.file.name, size: r.file.size, pageCount: r.pages.length, sha256: r.sha256 }, o.signal);
    id = up.id;
    try {
      for (let i = 0; i < up.urls.length; i++) {
        const res = await fetch(up.urls[i], { method: "PUT", body: r.file.slice(i * PDF_PART_BYTES, (i + 1) * PDF_PART_BYTES), signal: o.signal });
        if (!res.ok) throw new Error("Upload failed. Check your connection and try again.");
        o.onProgress?.(Math.min(r.file.size, (i + 1) * PDF_PART_BYTES), r.file.size);
      }
      await api({ action: "complete", id }, o.signal);
    } catch (e) {
      await api({ action: "abort", id }).catch(() => {});
      throw e;
    }
  }
  await cachePdf(id, r.file);
  return id;
}
