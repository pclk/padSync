import "@/lib/rich-styles";
import type { Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { strokeBox, unionBox } from "@/ink/geometry";
import { buildNativeSectionSpec, isPureQuartzSection, textBoxBottom } from "@/lib/export";
import { canUseMacNative, nativeExportVectorPdf, type NativeVectorPageSpec } from "@/lib/mac-native";
import { renderMarkdown } from "@/lib/markdown";
import { openedFolds } from "@/lib/page-folds";
import { sectionPaperStyle } from "@/lib/paper";
import { buildPdf, sectionPage, type PdfPage } from "@/lib/pdf-export";
import { spaceBlocks } from "@/lib/lesson-blocks";
import { measureLines, setOpen } from "@/lib/fold-sheet";
import { PageInk, setPageInk, type PageRow } from "@/lib/page-ink";
import { foldRowId, PageOpening } from "@/lib/page-opening";
import { liveSections, pageChildren, pageFoldRows } from "@/lib/store";
import { PAGE_WIDTH, type FoldEntity, type ImageEntity, type SectionEntity, type StrokeEntity, type TextBoxData, type TextBoxEntity } from "@/lib/types";
import { exportReport, type ConversionReport } from "@/lib/fidelity";
import { Blocks, HtmlBackdrop, HtmlColumn, htmlPx, MarginColumn, SectionHeader } from "./SectionContent";

// A read-only copy of SectionView's page markup, so sections that aren't on screen (another
// notebook, or pages the editor folds away) can be exported. Ink and PDF pages are painted by
// sectionPng from the database, so they are left out here. Unlike the editor, the content stays
// in normal flow, so the section is as tall as what's printed on it.
export function PrintSection({ section, index, minHeight, texts, images }: { section: SectionEntity; index: number; minHeight: number; texts: TextBoxEntity[]; images: ImageEntity[] }) {
  const margin = section.data.margin;
  const marginPx = margin ? Math.round(PAGE_WIDTH * (margin.width ?? 0.3)) : 0;
  return (
    <section data-section-id={section.id} className={`paper template-${section.data.template} relative bg-white`} style={{ ...sectionPaperStyle(section.data), width: PAGE_WIDTH, minHeight }}>
      {margin && <MarginColumn margin={margin} width={marginPx} />}
      {section.data.html ? (
        // A padSync HTML page (an imported lesson or a course page): the page, then the pad.
        <>
          <HtmlBackdrop html={section.data.html} />
          <div className="section-content relative">
            <HtmlColumn html={section.data.html} compact={section.data.compactRows} />
          </div>
        </>
      ) : (
        <div className={`section-content relative px-14 pt-8 pb-6${section.data.chapter ? " book-prose" : ""}`} style={{ marginLeft: margin?.side === "left" ? marginPx : 0, marginRight: margin && margin.side !== "left" ? marginPx : 0 }}>
          {!section.data.pdf && <SectionHeader section={section} index={index} />}
          <Blocks blocks={section.data.blocks} />
        </div>
      )}
      {images.map((im) => (
        <img key={im.id} src={im.data.src} alt="" className="absolute" style={{ left: im.data.x, top: im.data.y, width: im.data.w, height: im.data.h }} />
      ))}
      {texts.map((tb) => (
        <div
          key={tb.id}
          data-textbox="1"
          className="textbox absolute z-10 rounded p-1 leading-snug"
          style={{ left: tb.data.x, top: tb.data.y, width: tb.data.w, fontSize: tb.data.fontSize, color: tb.data.color }}
          dangerouslySetInnerHTML={{ __html: renderMarkdown(tb.data.text) }}
        />
      ))}
    </section>
  );
}

const nextFrame = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** An off-screen host for printing, removed afterwards. */
async function offscreen<T>(run: (root: Root, host: HTMLElement) => Promise<T>): Promise<T> {
  const host = document.createElement("div");
  host.style.cssText = `position:fixed;left:-100000px;top:0;width:${PAGE_WIDTH}px;pointer-events:none`;
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    return await run(root, host);
  } finally {
    root.unmount();
    host.remove();
  }
}

/** Mounts one section, lets its pictures and fonts load, grows it to fit its notes, hands it to
 *  `withEl`, and unmounts it: only one section's DOM and pictures are alive at a time. */
async function withPrinted<T>(root: Root, host: HTMLElement, s: SectionEntity, index: number, withEl: (el: HTMLElement) => Promise<T>): Promise<T> {
  const [keptStrokes, keptTexts, keptImages, folds] = await Promise.all([
    pageChildren<StrokeEntity>(s.id, "stroke"),
    pageChildren<TextBoxEntity>(s.id, "textbox"),
    pageChildren<ImageEntity>(s.id, "image"),
    s.data.html ? pageFoldRows(s.id) : [],
  ]);
  const kept = [...keptStrokes, ...keptTexts, ...keptImages];
  const render = (ink: PageInk) => {
    const strokes = ink.all(keptStrokes), texts = ink.all(keptTexts), images = ink.all(keptImages);
    const minHeight = printHeight(s, strokes, texts, images);
    flushSync(() => root.render(<PrintSection key={s.id} section={s} index={index} minHeight={minHeight} texts={texts} images={images} />));
  };
  try {
    render(new PageInk(s.id, null));
    await Promise.all([...host.querySelectorAll("img")].map((img) => img.decode().catch(() => undefined)));
    await document.fonts?.ready;
    const el = host.querySelector<HTMLElement>(`[data-section-id="${CSS.escape(s.id)}"]`);
    if (!el) throw new Error(`Could not render section ${index + 1}`);
    if (folds.length) {
      const ink = openLines(el.querySelector<HTMLElement>(".section-content")!, s, folds, kept);
      render(ink);
      setPageInk(el, ink);
    }
    // A long note can run past the estimate: the paper covers it.
    const notes = textBoxBottom(el);
    if (notes + 48 > el.offsetHeight) el.style.minHeight = `${Math.ceil(notes + 48)}px`;
    return await withEl(el);
  } finally {
    flushSync(() => root.render(null));
  }
}

/** Opens the lines of a printed page that are open in the notebook, and any with your own writing behind
 *  them, which would otherwise be left out. */
function openLines(content: HTMLElement, section: SectionEntity, folds: FoldEntity[], kept: PageRow[]): PageInk {
  const sectionId = section.id, column = section.data.html && htmlPx(section.data.html);
  const laid = measureLines(content), written = new Set(kept.map((r) => r.parentId));
  const rows = new Map(folds.map((r) => [r.id, { id: r.id, data: { ...r.data, open: r.data.open || written.has(r.id) } }]));
  let opening = new PageOpening(laid.closed, laid.sheet, [...rows.values()], column);
  for (;;) {
    const line = opening.lines().find((l) => opening.hides(l.n, written));
    if (!line) break;
    const id = foldRowId(sectionId, line.key);
    rows.set(id, { id, data: { ...rows.get(id)?.data, key: line.key, open: true } });
    opening = new PageOpening(laid.closed, laid.sheet, [...rows.values()], column);
  }
  const open = new Set(opening.lines().filter((l) => l.open).map((l) => l.key));
  setOpen(content, (key) => open.has(key), (key) => opening.leadOf(key));
  spaceBlocks(content, opening.dividers);
  return new PageInk(sectionId, opening);
}

function printHeight(s: SectionEntity, strokes: StrokeEntity[], texts: TextBoxEntity[], images: ImageEntity[]): number {
  const inkBottom = unionBox(strokes.map(strokeBox))?.maxY ?? 0;
  const textBottom = texts.reduce((m, t) => Math.max(m, t.data.y + 200), 0);
  const imageBottom = images.reduce((m, t) => Math.max(m, t.data.y + t.data.h + 48), 0);
  return Math.ceil(Math.max(s.data.minHeight, s.data.pdf?.height ?? 0, inkBottom + 48, textBottom, imageBottom));
}

const printOne = (root: Root, host: HTMLElement, s: SectionEntity, index: number) => withPrinted(root, host, s, index, (el) => sectionPage(s, el));

/** One section's page element, mounted off screen while `withEl` runs: for a section the editor
 *  hasn't mounted (it windows long notebooks), such as a render for the chat's context. */
export function withOffscreenSection<T>(s: SectionEntity, index: number, withEl: (el: HTMLElement) => Promise<T>): Promise<T> {
  return offscreen((root, host) => withPrinted(root, host, s, index, withEl));
}

/** The page after a page that has drop-downs: what's behind them, open. It has no ink of its own. */
function foldsSection(s: SectionEntity): SectionEntity | null {
  const body = s.data.html && openedFolds(s.data.html.body);
  if (!body) return null;
  return { ...s, id: `${s.id}~folds`, data: { ...s.data, minHeight: 0, html: { ...s.data.html!, body, semantic: undefined } } };
}

/** These sections as pages, rendered off screen one at a time, in order. A page with drop-downs is
 *  followed by one of what they hold: a PDF can't open them. */
async function printSections(root: Root, host: HTMLElement, sections: SectionEntity[], onEach: (done: number) => void, signal?: AbortSignal): Promise<PdfPage[]> {
  const pages: PdfPage[] = [];
  for (const [i, s] of sections.entries()) {
    signal?.throwIfAborted();
    pages.push(await printOne(root, host, s, i));
    const folds = foldsSection(s);
    if (folds) pages.push(await printOne(root, host, folds, i));
    onEach(i + 1);
    // Let the progress show and the last section's memory go.
    await nextFrame();
  }
  return pages;
}

/** Attempts a pure-Quartz vector PDF export inside padSync.app when every section is PDF/ink-only. */
async function tryNativeSectionsPdf(sections: SectionEntity[], onProgress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<Blob | null> {
  if (!canUseMacNative() || !sections.length || !sections.every(isPureQuartzSection)) return null;
  const specs: NativeVectorPageSpec[] = [];
  for (const [i, s] of sections.entries()) {
    signal?.throwIfAborted();
    const spec = await buildNativeSectionSpec(s, {}, signal);
    if (!spec) return null;
    specs.push(spec);
    onProgress?.(Math.max(1, Math.floor((i + 1) * 0.5)), sections.length);
  }
  const blob = await nativeExportVectorPdf(specs, signal);
  if (blob) onProgress?.(sections.length, sections.length);
  return blob;
}

/** A notebook's sections as a PDF, all of them, whatever the editor folds (questions only) or
 *  hasn't mounted. */
export async function sectionsPdf(sections: SectionEntity[], onProgress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<Blob> {
  const native = await tryNativeSectionsPdf(sections, onProgress, signal);
  if (native) return native;
  const pages = await offscreen((root, host) => printSections(root, host, sections, (done) => onProgress?.(done, sections.length), signal));
  if (pages.length < sections.length) throw new Error(`Rendered ${pages.length} of ${sections.length} sections`);
  return buildPdf(pages);
}

/** What exporting these notebooks would lose, before anything is rendered (FT-016): `hidden` is
 *  what the editor folds away on screen (Questions only), which the PDF still includes. */
export async function exportCheck(sourceName: string, notebookIds: string[], hidden?: ReadonlySet<string>): Promise<ConversionReport> {
  const sections: SectionEntity[] = [];
  for (const id of notebookIds) sections.push(...(await liveSections(id)));
  const textboxes = new Map<string, TextBoxData[]>();
  for (const s of sections) {
    const t = await pageChildren<TextBoxEntity>(s.id, "textbox");
    if (t.length) textboxes.set(s.id, t.map((e) => e.data));
  }
  return exportReport(sourceName, sections, { hidden, textboxes });
}

/** Renders the notebooks off screen, one section at a time, into a single PDF in the given order. */
export async function notebooksPdf(notebookIds: string[], onProgress?: (done: number, total: number) => void, signal?: AbortSignal): Promise<Blob> {
  if (canUseMacNative()) {
    const all: SectionEntity[] = [];
    for (const id of notebookIds) all.push(...(await liveSections(id)));
    if (all.length && all.every(isPureQuartzSection)) {
      const native = await tryNativeSectionsPdf(all, (done, total) => onProgress?.((done / total) * notebookIds.length, notebookIds.length), signal);
      if (native) return native;
    }
  }
  const parts = await offscreen(async (root, host) => {
    const parts: PdfPage[] = [];
    for (const [n, id] of notebookIds.entries()) {
      const sections = await liveSections(id);
      if (!sections.length) continue;
      parts.push(...(await printSections(root, host, sections, (done) => onProgress?.(n + done / sections.length, notebookIds.length), signal)));
    }
    return parts;
  });
  return buildPdf(parts);
}
