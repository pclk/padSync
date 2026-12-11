import { buildPdf, type ExportControl, type PdfPage } from "./pdf-export";
import { nativeExportSheetsPdf } from "./mac-native";

// Printable sheets on real paper (FT-038 workbook, FT-039 reference sheet): A4 or US Letter pages
// laid out as HTML, captured one at a time at print resolution and put into a PDF whose pages are
// exactly the paper's size.

/** Paper in CSS px (96 per inch): A4 is 595.28 × 841.89 pt, Letter 612 × 792 pt. */
export const PAPER = {
  a4: { w: 595.28 / 0.75, h: 841.89 / 0.75 },
  letter: { w: 612 / 0.75, h: 792 / 0.75 },
} as const;
export type Paper = keyof typeof PAPER;
/** Print margin: 14 mm. */
export const MARGIN_PX = (14 / 25.4) * 96;

/** Captures `el` (one sheet, laid out at the paper's size) as a PDF page at `scale`× for print. */
export async function capturePage(el: HTMLElement, paper: Paper, scale = 2.5): Promise<PdfPage> {
  const { toCanvas } = await import("html-to-image");
  const size = PAPER[paper];
  const canvas = await toCanvas(el, { width: Math.round(size.w), height: Math.round(size.h), pixelRatio: scale, backgroundColor: "#ffffff" });
  const jpeg = await new Promise<Blob>((ok, fail) => canvas.toBlob((b) => (b ? ok(b) : fail(new Error("Couldn't draw the page."))), "image/jpeg", 0.92));
  return { jpeg: new Uint8Array(await jpeg.arrayBuffer()), w: canvas.width, h: canvas.height, cssW: size.w, cssH: size.h };
}

/** Renders each sheet's HTML off screen, one at a time, into a PDF. */
export async function sheetsPdf(sheets: string[], paper: Paper, css: string, capture: (el: HTMLElement, paper: Paper) => Promise<PdfPage> = capturePage, control: ExportControl = {}): Promise<Blob> {
  // Inside padSync.app with the default exporter, render true vector PDF sheets natively via WKWebView.pdf + PDFKit.
  if (capture === capturePage && sheets.length) {
    const size = PAPER[paper];
    const native = await nativeExportSheetsPdf(sheets, size.w, size.h, MARGIN_PX, css, control.signal);
    if (native) {
      control.onProgress?.(sheets.length, sheets.length);
      return native;
    }
  }
  const host = document.createElement("div");
  host.style.cssText = `position:fixed;left:-100000px;top:0;pointer-events:none`;
  document.body.append(host);
  try {
    const pages: PdfPage[] = [];
    for (const [i, html] of sheets.entries()) {
      control.signal?.throwIfAborted();
      host.innerHTML = `<style>${css}</style><div class="print-sheet" style="width:${PAPER[paper].w}px;height:${PAPER[paper].h}px;padding:${MARGIN_PX}px;box-sizing:border-box;background:#fff;overflow:hidden">${html}</div>`;
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      pages.push(await capture(host.querySelector<HTMLElement>(".print-sheet")!, paper));
      control.onProgress?.(i + 1, sheets.length);
    }
    return buildPdf(pages);
  } finally {
    host.remove();
  }
}
