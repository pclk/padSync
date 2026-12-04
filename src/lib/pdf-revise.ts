import { nanoid } from "nanoid";
import { cachePdf, pdfEngine } from "./pdf";
import { MAX_PDF_BYTES, PDF_PART_BYTES, pdfSignature } from "./pdf-meta";
import { nativeStore } from "./native-store";

// A revised PDF read and stored as an import would (src/components/PdfImport.tsx): its pages' text
// for matching (src/lib/pdf-migration.ts), then uploaded, kept in this browser and handed to the
// iPad app. Uploaded only once the plan is accepted, so cancelling leaves nothing behind.

export interface RevisedPdf { file: File; pages: { width: number; height: number; text: string }[]; sha256: string }

export async function readRevisedPdf(file: File, signal?: AbortSignal): Promise<RevisedPdf> {
  if (file.size > MAX_PDF_BYTES || !pdfSignature(new Uint8Array(await file.slice(0, 5).arrayBuffer()))) throw new Error("Choose a PDF up to 100 MiB.");
  const bytes = await file.arrayBuffer();
  const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
  const doc = await (await pdfEngine()).getDocument({ data: new Uint8Array(bytes), disableWorkerRendering: true }).promise;
  try {
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      signal?.throwIfAborted();
      const p = await doc.getPage(i), v = p.getViewport({ scale: 1 }), t = await p.getTextContent();
      pages.push({ width: v.width, height: v.height, text: t.items.map((x) => ("str" in x ? x.str + (x.hasEOL ? "\n" : " ") : "")).join("").replace(/\0/g, "") });
      p.cleanup();
    }
    return { file, pages, sha256 };
  } finally {
    await doc.loadingTask.destroy();
  }
}

async function api(body: unknown, signal?: AbortSignal) {
  const r = await fetch("/api/pdfs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || "PDF upload failed");
  return d;
}

/** Stores the revised PDF (uploaded unless `local`) and returns its document id. */
export async function storeRevisedPdf(r: RevisedPdf, notebookId: string, o: { local?: boolean; signal?: AbortSignal } = {}): Promise<string> {
  let id = `local-${nanoid()}`;
  if (!o.local) {
    const up = await api({ action: "create", notebookId, name: r.file.name, size: r.file.size, pageCount: r.pages.length, sha256: r.sha256 }, o.signal);
    id = up.id;
    try {
      for (let i = 0; i < up.urls.length; i++) {
        const res = await fetch(up.urls[i], { method: "PUT", body: r.file.slice(i * PDF_PART_BYTES, (i + 1) * PDF_PART_BYTES), signal: o.signal });
        if (!res.ok) throw new Error("Upload failed. Check your connection and try again.");
      }
      await api({ action: "complete", id }, o.signal);
    } catch (e) {
      await api({ action: "abort", id }).catch(() => {});
      throw e;
    }
  }
  await cachePdf(id, r.file);
  const store = nativeStore();
  if (store && store.version >= 5) await store.savePdf(id, r.file, o.signal);
  return id;
}
