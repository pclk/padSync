import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Blocks, HtmlColumn, MarginColumn, SectionHeader } from "@/components/SectionContent";
import { openedFolds } from "@/lib/page-folds";
import { PAGE_WIDTH, type SectionEntity } from "@/lib/types";
import type { SlotQuestion } from "@/lib/your-questions";
import { measureGeometry } from "@/lib/artifact-geometry";
import { openSheet, sheetGeometry } from "@/lib/fold-sheet";

// The iPad app's block renderer: an offscreen WKWebView loads this page from the app bundle,
// calls `padsyncRender` with a section and snapshots the result behind the PencilKit canvas.
// Same components and CSS as SectionView.tsx, so the content height (and the ink on top) lines
// up with the web.

const root = createRoot(document.getElementById("root")!);

function Section({ section, index, questions }: { section: SectionEntity; index: number; questions?: Map<string, SlotQuestion[]> }) {
  const margin = section.data.margin;
  const marginPx = margin ? Math.round(PAGE_WIDTH * (margin.width ?? 0.3)) : 0;
  if (section.data.html)
    return (
      <section className="paper relative" style={{ width: PAGE_WIDTH, background: "transparent" }}>
        <div id="content" className="section-content">
          <HtmlColumn html={section.data.html} compact={section.data.compactRows} questions={questions} />
        </div>
      </section>
    );
  return (
    <section className="paper relative" style={{ width: PAGE_WIDTH, background: "transparent" }}>
      {margin && <MarginColumn margin={margin} width={marginPx} />}
      <div id="content" className={`section-content px-14 pt-8 pb-6${section.data.chapter ? " book-prose" : ""}`} style={{ marginLeft: margin?.side === "left" ? marginPx : 0, marginRight: margin && margin.side !== "left" ? marginPx : 0 }}>
        {!section.data.pdf && <SectionHeader section={section} index={index} />}
        <Blocks blocks={section.data.blocks ?? []} />
      </div>
    </section>
  );
}

async function settle() {
  const images = [...document.images].filter((img) => !img.complete);
  await Promise.all(images.map((img) => new Promise((done) => { img.onload = img.onerror = done; })));
  await document.fonts.ready;
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
}

/** Renders a section and returns its content height (`contentH` in SectionView.tsx) and the
 *  height to snapshot, which also covers the annotation column's prompts. `questions` (concept →
 *  the questions you asked, src/lib/your-questions.ts) fills the page's "Your questions" slots; the
 *  app passes none yet, and the slot's hint, at the same height, stays. */
let renders = 0;
async function padsyncRender(section: SectionEntity, index: number, questions?: Record<string, SlotQuestion[]>) {
  // A page of its own each time: padsyncSheet opens the drop-downs of the one it leaves.
  flushSync(() => root.render(<Section key={++renders} section={section} index={index} questions={questions ? new Map(Object.entries(questions)) : undefined} />));
  await settle();
  const content = document.getElementById("content")!;
  const margin = document.querySelector<HTMLElement>("[data-margin]");
  const marginBottom = margin ? Math.max(0, ...[...margin.children].map((c) => (c as HTMLElement).offsetTop + (c as HTMLElement).offsetHeight)) : 0;
  return { contentHeight: content.offsetHeight, snapshotHeight: Math.ceil(Math.max(content.offsetHeight, marginBottom)) };
}

/** After padsyncRender: the rendered section's geometry for its canonical artifact (src/lib/artifact-geometry.ts). */
function padsyncGeometry(producer: string, snapshotHeight: number) {
  const content = document.getElementById("content")!;
  return measureGeometry({ producer, section: content.closest("section")!, content, blocksRoot: content, snapshotHeight });
}

/** After padsyncRender: the same page with every drop-down open, the fold sheet its lines open out of
 *  (src/lib/page-opening.ts), and its height. Null when the page has no drop-down. */
async function padsyncSheet() {
  const content = document.getElementById("content")!;
  if (!content.querySelector("details")) return null;
  openSheet(content);
  await settle();
  return { height: content.offsetHeight };
}

/** After padsyncSheet: the sheet's geometry, with what each line opens. */
function padsyncSheetGeometry(producer: string) {
  const content = document.getElementById("content")!;
  return sheetGeometry(measureGeometry({ producer, section: content.closest("section")!, content, blocksRoot: content, snapshotHeight: content.offsetHeight }), content);
}

/** The body of the page after this one in an exported PDF: what its drop-downs hold, open. */
const padsyncOpened = (section: SectionEntity) => (section.data.html ? openedFolds(section.data.html.body) : null);

Object.assign(window, { padsyncRender, padsyncGeometry, padsyncSheet, padsyncSheetGeometry, padsyncOpened });
