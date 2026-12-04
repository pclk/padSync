import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Blocks, HtmlColumn, MarginColumn, SectionHeader } from "@/components/SectionContent";
import { PAGE_WIDTH, type FolderEntity, type NotebookEntity, type ReadingData, type SectionEntity, type StudyData } from "@/lib/types";
import { studyFile } from "@/lib/study-file";
import { companionOf, readingContext } from "@/lib/reading";
import { DEFAULT_CONTEXT, buildBundle, type BundleInput, type ContextOptions, type Raster } from "@/lib/context";
import { hintBundle, hintContext } from "@/lib/hints";
import { readView } from "@/lib/section-span";

// The iPad app's block renderer: an offscreen WKWebView loads this page from the app bundle,
// calls `padsyncRender` with a section and snapshots the result behind the PencilKit canvas.
// Same components and CSS as SectionView.tsx, so the content height (and the ink on top) lines
// up with the web.

const root = createRoot(document.getElementById("root")!);

function Section({ section, index }: { section: SectionEntity; index: number }) {
  const margin = section.data.margin;
  const marginPx = margin ? Math.round(PAGE_WIDTH * (margin.width ?? 0.3)) : 0;
  if (section.data.html)
    return (
      <section className="paper relative" style={{ width: PAGE_WIDTH, background: "transparent" }}>
        <div id="content" className="section-content">
          <HtmlColumn html={section.data.html} />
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
 *  height to snapshot, which also covers the annotation column's prompts. */
async function padsyncRender(section: SectionEntity, index: number) {
  flushSync(() => root.render(<Section section={section} index={index} />));
  await settle();
  const content = document.getElementById("content")!;
  const margin = document.querySelector<HTMLElement>("[data-margin]");
  const marginBottom = margin ? Math.max(0, ...[...margin.children].map((c) => (c as HTMLElement).offsetTop + (c as HTMLElement).offsetHeight)) : 0;
  return { contentHeight: content.offsetHeight, snapshotHeight: Math.ceil(Math.max(content.offsetHeight, marginBottom)) };
}

Object.assign(window, { padsyncRender });

/** The web's own Ask AI bundle builder (src/lib/context.ts), so a prompt sent from the app carries
 *  exactly the files the web would send. `scope` is a prompt's context (section, selection,
 *  notebook); renders and the selection crop come from the app. */
function padsyncBundle(input: BundleInput & { reading?: ReadingData }, scope: "section" | "selection" | "notebook", sectionId: string, span?: { sectionIds: string[]; view: unknown; hint?: boolean; focus?: Raster | null }) {
  // A book in reading mode (src/lib/reading.ts): the app sends the notebook's reading data.
  const companion = companionOf(input);
  const o: ContextOptions = {
    ...(companion ? { reading: readingContext(input.title, companion, input.sections, input.sections.findIndex((s) => s.id === sectionId)) } : {}),
    ...DEFAULT_CONTEXT,
    scope: scope === "selection" ? "selection" : scope === "notebook" ? "all" : "sections",
    // A section prompt may cover a neighbour or the screen (src/lib/section-span.ts).
    sectionIds: scope === "section" ? (span?.sectionIds.length ? span.sectionIds : [sectionId]) : [],
    view: scope === "section" ? readView(span?.view) : null,
  };
  // A hint (FT-031): the whole section uncropped, how to answer, the lasso as a focus (src/lib/hints.ts).
  if (span?.hint) {
    const b = buildBundle(input, hintContext(o, sectionId));
    return b.error ? b : hintBundle(b, span.focus);
  }
  return buildBundle(input, o);
}

Object.assign(window, { padsyncBundle });

/** `study.md` for a prompt about one course concept's section (src/lib/study.ts), from the app's
 *  own rows: the notebook, the section, its course folder and the concept's study record. Null when
 *  the section isn't a concept's or the notebook isn't in a course. */
function padsyncStudy(input: { notebook: NotebookEntity; section: SectionEntity; course: FolderEntity; record?: StudyData | null }) {
  return studyFile(input.notebook, input.section, input.course, input.record ?? null);
}

Object.assign(window, { padsyncStudy });
