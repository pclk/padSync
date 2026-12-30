import { PAGE_WIDTH, SCREEN_HEIGHT, type SectionData, type Template } from './types';
export const MAX_PDF_BYTES = 100 * 1024 * 1024;
export const PDF_PART_BYTES = 8 * 1024 * 1024;
/** `width`: how wide the page shows, from the left edge (the full page width when missing); a PDF
 *  imported for reading is narrower, with the notes margin beside it. */
export interface PdfPage {
  documentId: string; name: string; page: number; height: number; width?: number; text: string;
  /** How far the notes under this slide moved when it filled the page (slide-layout.ts): the way back beside it. */
  notesShift?: [number, number];
}
export const pdfWidth = (page: Pick<PdfPage, 'width'>) => page.width ?? PAGE_WIDTH;
/** How a PDF's slides go in a new notebook: on the left half of the page with `paper` around them, or as wide as the page. */
export interface SlidesChoice { half: boolean; paper: Template }
/** A `w` × `h` page as a slide. On the left half it has the page's height to write in, up to a screen, as it would at full width. */
export function slideFrame(w: number, h: number, half: boolean) {
  const full = Math.ceil(PAGE_WIDTH * h / w);
  if (!half) return { width: PAGE_WIDTH, height: full, minHeight: full };
  const width = PAGE_WIDTH / 2, height = Math.ceil(width * h / w);
  return { width, height, minHeight: Math.max(height, Math.min(full, SCREEN_HEIGHT)) };
}
/** `margin`: the notes margin's share of the width, for a PDF read as a book. `slides`: for any other. */
export function pdfSections(documentId: string, name: string, pages: { width: number; height: number; text: string }[], margin?: number, slides?: SlidesChoice): Omit<SectionData, 'order' | 'createdAt'>[] {
  if (!pages.length || pages.length > 2000 || pages.some(p => !Number.isFinite(p.width) || !Number.isFinite(p.height) || p.width <= 0 || p.height <= 0 || p.height / p.width > 8)) throw new Error('Unsupported PDF page dimensions or count');
  const width = margin ? PAGE_WIDTH - Math.round(PAGE_WIDTH * margin) : PAGE_WIDTH;
  return pages.map((p, i) => {
    if (!margin && slides?.half) {
      const { width: w, height: h, minHeight } = slideFrame(p.width, p.height, true);
      return { title: String(i + 1), blocks: [], template: slides.paper, minHeight, pdf: { documentId, name, page: i + 1, height: h, width: w, text: p.text } };
    }
    const height = Math.ceil(width * p.height / p.width);
    return { title: String(i + 1), blocks: [], template: 'plain', minHeight: height, pdf: { documentId, name, page: i + 1, height, ...(margin ? { width } : {}), text: p.text }, ...(margin ? { margin: { side: 'right' as const, width: margin } } : {}) };
  });
}
/** A page's title. An imported PDF's pages are titled with only a number, so they go by their place: "Page 3" (H-014). */
export const pageName = (d: Pick<SectionData, 'title' | 'pdf'>, index: number) => d.pdf && /^\d+$/.test(d.title ?? '') ? `Page ${index + 1}` : d.title;
export const pdfSignature = (bytes: Uint8Array) => bytes.length >= 5 && [37,80,68,70,45].every((b,i) => bytes[i] === b);
