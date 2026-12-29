import { debugNow, recordSyncPaint, registerDebugProbe } from "@/lib/sync-debug";
import { useNavigate } from "react-router";
import { renderFlag } from "@/lib/render-flags";

import { useLiveQuery } from "dexie-react-hooks";
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import type { InkController, Selection, SectionHandle } from "@/ink/controller";
import { strokeBox, unionBox, type Box } from "@/ink/geometry";
import { hasCachedPath, paintStrokes, pathCacheSize } from "@/ink/render";
import { warmJobs, warmThenPaint } from "@/ink/tile-warm";
import { paintDelta, planTiles, sameVersions, tileScale } from "@/ink/tiles";
import { renderMarkdown } from "@/lib/markdown";
import { sectionPaperStyle } from "@/lib/paper";
import { liveChildren, logEvent, pageChildren, pageFoldRows, putEntities, setDeleted, updateData } from "@/lib/store";
import { PAGE_WIDTH, type EntityKind, type FoldEntity, type ImageEntity, type SectionData, type SectionEntity, type StrokeEntity, type StudyEntity, type TextBoxData, type TextBoxEntity } from "@/lib/types";

import type { LassoAction } from "@/lib/lasso-settings";
import { PdfBackground } from "./PdfBackground";
import { ArtifactPage, useForeignArtifact } from "./ArtifactPage";
import { CourseTool } from "./CourseTool";
import { Blocks, HtmlBackdrop, HtmlColumn, MarginColumn, SectionHeader, htmlPx } from "./SectionContent";
import { CropFrame } from "./CropFrame";
import { LayerContext } from "./LayerContext";
import { FeedbackContext } from "./ExamBar";
import { splitByLayer } from "@/lib/layers";
import { ResizeHandles } from "./ResizeHandles";
import { courseOf, getStudy, studyId } from "@/lib/study";
import { questionsFor, settledItems, slotConcepts, type SlotQuestion } from "@/lib/your-questions";
import { db } from "@/lib/db";
import { courseSheetProblems, matchOrigins, openOrigin, readReferenceProblems } from "@/lib/reference-practice";
import { isTap, pageTapTarget, type PageTap } from "@/lib/page-taps";
import { setPageInk, type PageInk, type PageRow } from "@/lib/page-ink";
import { BookBar } from "./BookBar";
import { FoldMarks } from "./FoldMarks";
import { LessonDividers, QuestionLines } from "./LessonDividers";
import { QuestionPreview } from "./QuestionPreview";
import { REPLY } from "@/lib/lesson-spacing";
import { usePageLines } from "./page-lines";
import { FollowUpRecord, TransferCheck } from "./PageChecks";

interface Props {
  section: SectionEntity;
  index: number;
  controller: InkController;
  zoom: number;
  /** This section's selection only, so other sections' memo holds while lassoing. */
  selection: Selection | null;
  draggingIds: Set<string> | null;
  /** The bar of Delete, Duplicate and Done over a selection; off when the lasso circle shows instead. */
  selectionBar?: boolean;
  /** The bar's other actions (Copy, Copy image, Crop), and whether each applies now. */
  onLassoAction?: (a: LassoAction) => void;
  canLasso?: (a: LassoAction) => boolean;
  editingTextId: string | null;
  setEditingTextId: (id: string | null) => void;
  registerEl: (id: string, el: HTMLElement | null) => void;
  textMode: boolean;
  /** The picture being cropped here, and the frame it starts at (NotebookEditor). */
  cropping?: { imageId: string; initial: Box } | null;
  /** The crop frame closed: the part to keep, or null to leave the picture be. */
  onCropDone?: (keep: Box | null) => void;
  /** The iPad is on this page: it is outlined, always. */
  ipadHere?: boolean;
  /** The chat's next message sends this page: all of it, or from sentY0 to sentY1 (the iPad's screen). */
  sent?: boolean;
  sentY0?: number;
  sentY1?: number;
  /** Where the visible area starts (under the toolbar). */
  topInset?: number;
}

const NO_FOLDS: FoldEntity[] = [];

export const SectionView = memo(function SectionView(p: Props) {
  const { section, controller } = p;
  // An HTML page's lines open in it, and what's written on those is kept under them (page-opening.ts).
  const isHtml = !!section.data.html;
  const children = <T extends PageRow>(kind: EntityKind) => (isHtml ? pageChildren<T>(section.id, kind) : liveChildren<T>(section.id, kind));
  const keptStrokes = useLiveQuery(() => children<StrokeEntity>("stroke"), [section.id, isHtml], [] as StrokeEntity[]);
  const keptTexts = useLiveQuery(() => children<TextBoxEntity>("textbox"), [section.id, isHtml], [] as TextBoxEntity[]);
  const keptImages = useLiveQuery(() => children<ImageEntity>("image"), [section.id, isHtml], [] as ImageEntity[]);
  const foldRows = useLiveQuery(() => (isHtml ? pageFoldRows(section.id) : NO_FOLDS), [section.id, isHtml], NO_FOLDS);
  // Handwriting layers (FT-037): only the active layer's ink is handed to the controller (so only it
  // can be erased, lassoed or moved); other shown layers are drawn under it, overlays faintly.
  const layers = useContext(LayerContext);
  // A timed paper being sat (or not yet submitted): no Reveal until it's submitted (FT-023).
  const feedback = useContext(FeedbackContext);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  // A finger or mouse press on the HTML page's own controls (a solution's <summary>, a link to a
  // problem's sheet), handed to them when it lifts as a tap; the Pencil always writes (FT-036).
  const pageTap = useRef<{ tap: PageTap; x: number; y: number; id: number } | null>(null);
  // Problem pages of the course's sheets, to find the Reference's problems on them.
  const courseSheets = useLiveQuery(async () => {
    if (!isHtml) return [];
    const course = await courseOf(section.notebookId);
    return course ? (await courseSheetProblems(course.id)).filter((x) => x.notebookId !== section.notebookId) : [];
  }, [isHtml, section.notebookId]);
  const htmlBody = section.data.html?.body;
  // The questions you asked about the page's concepts, for its "Your questions" slots (plan 2.2).
  const slotKeys = useMemo(() => slotConcepts(htmlBody).join(" "), [htmlBody]);
  const questions = useLiveQuery(async () => {
    if (!slotKeys) return undefined;
    const course = await courseOf(section.notebookId);
    if (!course) return undefined;
    const concepts = slotKeys.split(" ");
    const rows = (await db.entities.bulkGet(concepts.map((c) => studyId(course.id, c)))) as (StudyEntity | undefined)[];
    const out = new Map<string, SlotQuestion[]>();
    for (let i = 0; i < concepts.length; i++) {
      const row = rows[i];
      if (row && !row.deleted) out.set(concepts[i], questionsFor(row.data));
    }
    return out;
  }, [slotKeys, section.notebookId]);
  // What's settled on the concept's record since its For-you block was written.
  const personal = htmlBody?.includes("data-personal") ? section.data.html?.concept : undefined;
  const settled = useLiveQuery(async () => {
    const course = personal ? await courseOf(section.notebookId) : null;
    return course && personal ? settledItems((await getStudy(course.id, personal))?.data) : undefined;
  }, [personal, section.notebookId]);
  useEffect(() => {
    const root = contentRef.current;
    if (!root || !htmlBody || !courseSheets?.length) return;
    const made: HTMLElement[] = [];
    for (const [unit, ref] of matchOrigins(readReferenceProblems(root), courseSheets)) {
      const el = root.querySelector<HTMLElement>(`.problem[data-unit="${CSS.escape(unit)}"]`);
      if (!el) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "origin-link";
      b.textContent = "Work on it on its sheet";
      b.dataset.openOrigin = ref.sectionId;
      b.dataset.originNotebook = ref.notebookId;
      const title = el.querySelector(".qtitle");
      if (title) title.after(b);
      else el.prepend(b);
      made.push(b);
    }
    return () => made.forEach((b) => b.remove());
  }, [courseSheets, htmlBody]);
  const goToSheet = (el: HTMLElement) => openOrigin({ notebookId: el.dataset.originNotebook!, sectionId: el.dataset.openOrigin! }, section.notebookId, (href) => navigate(href));
  const [contentH, setContentH] = useState(0);

  useLayoutEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setContentH(el.offsetHeight));
    ro.observe(el);
    setContentH(el.offsetHeight);
    return () => ro.disconnect();
  }, []);

  // Ink on a page laid out elsewhere (an iPad): drawn from that layout's artifact, so it stays put.
  const foreign = useForeignArtifact(section.data, p.index, keptStrokes.length + keptTexts.length + keptImages.length > 0 || foldRows.some(r => r.data.space !== undefined));
  const shownRows = useRef<PageRow[]>([]);
  const page = usePageLines({ section, root: contentRef, rows: foldRows, foreign, questions, zoom: p.zoom, topInset: p.topInset ?? 0, controller, shownRows });
  const [preview, setPreview] = useState<string | null>(null);
  const closePreview = useCallback(() => setPreview(null), []);
  const reading = preview && page.lines.find(l => l.key === preview && !l.open);
  if (preview && !reading) closePreview();
  // A normal tap only reads the answer. Explicit expansion, closing an open line,
  // and navigation to existing ink still use the shared page layout.
  const pressLine = (n: number) => {
    const line = page.lines.find(l => l.n === n);
    if (!line) return;
    if (!line.open && !line.wide && REPLY.test(line.title)) {
      setPreview(line.key === preview ? null : line.key);
      return;
    }
    closePreview();
    page.toggle(n);
  };
  const { ink, opening } = page;
  const allStrokes = useMemo(() => ink.all(keptStrokes), [ink, keptStrokes]);
  const textboxes = useMemo(() => ink.all(keptTexts), [ink, keptTexts]);
  const images = useMemo(() => ink.all(keptImages), [ink, keptImages]);
  const split = useMemo(() => splitByLayer(allStrokes, layers.view, layers.layered), [allStrokes, layers]);
  const strokes = split.active;
  const under = useMemo(() => [...split.visible, ...split.overlay], [split]);
  const strokesRef = useRef(strokes);
  const imagesRef = useRef(images);
  const inkRef = useRef(ink);
  const afterPen = useRef(page.afterPen);
  useLayoutEffect(() => { afterPen.current = page.afterPen; }, [page.afterPen]);
  useLayoutEffect(() => {
    strokesRef.current = strokes;
    imagesRef.current = images;
    inkRef.current = ink;
    shownRows.current = [...allStrokes, ...textboxes, ...images];
    const el = surfaceRef.current?.closest("section");
    if (el) setPageInk(el, ink);
  }, [strokes, images, ink, allStrokes, textboxes]);
  // The closed lines with your own writing behind them.
  const hiding = useMemo(() => {
    const written = new Set([...keptStrokes, ...keptTexts, ...keptImages].flatMap((r) => (r.parentId === section.id ? [] : [r.parentId])));
    return new Set(written.size && opening ? page.lines.filter((l) => opening.hides(l.n, written)).map((l) => l.n) : []);
  }, [keptStrokes, keptTexts, keptImages, section.id, opening, page.lines]);

  const inkBottom = useMemo(() => unionBox([...strokes, ...under].map(strokeBox))?.maxY ?? 0, [strokes, under]);
  const printedH = opening ? opening.closed.contentHeight + opening.grown : foreign ? foreign.geometry.contentHeight : contentH;
  const textBottom = textboxes.reduce((m, t) => Math.max(m, t.data.y + 120), 0);
  const imageBottom = images.reduce((m, t) => Math.max(m, t.data.y + t.data.h), 0);
  // Sections grow as you write near the bottom, so there is always room below your ink.
  const height = Math.ceil(Math.max(section.data.minHeight, printedH + 80, inkBottom + 360, textBottom + 200, imageBottom + 200));

  const handle = useMemo<SectionHandle>(
    () => ({
      id: section.id,
      get el() {
        return surfaceRef.current!;
      },
      strokes: () => strokesRef.current,
      images: () => imagesRef.current,
      ink: () => inkRef.current,
      afterPen: data => afterPen.current(data),
    }),
    [section.id],
  );

  useEffect(() => controller.registerSection(handle), [controller, handle]);
  // A stroke on a section that unmounts never gets its pointerup here; don't leave it open.
  useEffect(() => () => controller.endGesture(section.id), [controller, section.id]);

  // Empty transparent ink canvases compete with PDF pages for Safari’s bitmap memory.
  const tiles = useMemo(() => planTiles(height, strokes).filter(tile => tile.strokes.length > 0), [height, strokes]);
  const visibleTiles = useMemo(() => (split.visible.length ? planTiles(height, split.visible).filter((t) => t.strokes.length > 0) : []), [height, split.visible]);
  const overlayTiles = useMemo(() => (split.overlay.length ? planTiles(height, split.overlay).filter((t) => t.strokes.length > 0) : []), [height, split.overlay]);
  const margin = section.data.margin;
  const marginPx = margin ? Math.round(PAGE_WIDTH * (margin.width ?? 0.3)) : 0;

  const cropImage = p.cropping ? images.find((im) => im.id === p.cropping!.imageId) : undefined;
  // While a picture is cropped its frame stands in for the selection box.
  const sel = cropImage ? null : p.selection;
  const { registerEl } = p;
  const sectionRef = useCallback((el: HTMLElement | null) => registerEl(section.id, el), [registerEl, section.id]);

  // With the sectionScale flag off, the editor scales the whole notebook instead (the old way).
  const zoom = renderFlag("sectionScale") ? p.zoom : 1;
  return (
    // Layout zoom keeps page coordinates in notebook units without a persistent transformed
    // layer for Safari to tile. The wrapper also keeps zoom out of export and magnifier clones.
    <div className="shrink-0" style={{ width: PAGE_WIDTH, zoom }}>
    <section
      ref={sectionRef}
      data-section-id={section.id}
      className={`paper template-${section.data.template} relative bg-white shadow-[0_1px_3px_rgb(15_23_42/0.08),0_8px_24px_-8px_rgb(15_23_42/0.12)]`}
      style={{ ...sectionPaperStyle(section.data), width: PAGE_WIDTH, height }}
    >
      {section.data.pdf && <PdfBackground page={section.data.pdf} zoom={p.zoom} />}
      {margin && <MarginColumn margin={margin} width={marginPx} />}
      {section.data.html ? (
        // A padSync HTML page: the page on the left, the pad (the rest of the section) on the right.
        <>
          <HtmlBackdrop html={section.data.html} />
          {/* The ink surface takes the taps; a click that lands here is the keyboard's or VoiceOver's. */}
          <div ref={contentRef} className="section-content absolute left-0 top-0" style={{ visibility: foreign ? "hidden" : undefined }}
            onClick={(e) => {
              const summary = (e.target as Element).closest<HTMLElement>("summary");
              if (summary) { e.preventDefault(); pressLine(page.lineOf(summary)); }
            }}>
            <HtmlColumn html={section.data.html} compact={section.data.compactRows} questions={questions} settled={settled} />
          </div>
        </>
      ) : (
        <div ref={contentRef} className={`section-content absolute top-0 px-14 pt-8 pb-6${section.data.chapter ? " book-prose" : ""}`} style={{ left: margin?.side === "left" ? marginPx : 0, right: margin && margin.side !== "left" ? marginPx : 0, visibility: foreign ? "hidden" : undefined }}>
          {!section.data.pdf && <SectionHeader section={section} index={p.index} />}
          <Blocks blocks={section.data.blocks} />
        </div>
      )}
      {foreign && <ArtifactPage art={foreign} sheet={page.sheet} opening={opening} lines={page.lines} onLine={pressLine} blocks={section.data.blocks} zoom={p.zoom} />}
      {section.data.html && <QuestionLines dividers={page.dividers} column={htmlPx(section.data.html)} />}
      {section.data.html && <FoldMarks lines={page.lines} hiding={hiding} column={htmlPx(section.data.html)} />}

      {/* Pictures sit under the ink, so they can be written on. */}
      {images.map((im) => (
        <img
          key={im.id}
          src={im.data.src}
          alt=""
          draggable={false}
          data-page-image={im.id}
          className="pointer-events-none absolute select-none"
          style={{ left: im.data.x, top: im.data.y, width: im.data.w, height: im.data.h, visibility: p.draggingIds?.has(im.id) ? "hidden" : undefined }}
        />
      ))}

      {overlayTiles.length > 0 && (
        <div data-ink-layer="overlay" className="pointer-events-none absolute inset-0" style={{ opacity: layers.view.overlayOpacity }}>
          {overlayTiles.map((t) => <InkTile key={t.top} top={t.top} height={t.h} strokes={t.strokes} zoom={p.zoom} hidden={null} controller={controller} />)}
        </div>
      )}
      {visibleTiles.length > 0 && (
        <div data-ink-layer="visible" className="pointer-events-none absolute inset-0">
          {visibleTiles.map((t) => <InkTile key={t.top} top={t.top} height={t.h} strokes={t.strokes} zoom={p.zoom} hidden={null} controller={controller} />)}
        </div>
      )}
      {tiles.map((t) => (
        <InkTile key={t.top} top={t.top} height={t.h} strokes={t.strokes} zoom={p.zoom} hidden={p.draggingIds} controller={controller} />
      ))}

      {section.data.html?.tool && <CourseTool floating notebookId={section.notebookId} concept={section.data.html.concept} code={section.data.html.tool} title={section.data.title ?? "Course activity"} />}
      <div
        ref={surfaceRef}
        className="ink-surface absolute inset-0"
        style={{ cursor: p.textMode ? "text" : "crosshair" }}
        onPointerDown={(e) => {
          if (isHtml) {
            const tap = pageTapTarget(e.pointerType, document.elementsFromPoint(e.clientX, e.clientY), contentRef.current);
            if (tap) {
              pageTap.current = { tap, x: e.clientX, y: e.clientY, id: e.pointerId };
              e.preventDefault();
              return;
            }
          }
          if (p.editingTextId) p.setEditingTextId(null);
          controller.down(e.nativeEvent, handle);
        }}
        onPointerMove={(e) => { if (pageTap.current?.id !== e.pointerId) controller.move(e.nativeEvent, handle); }}
        onPointerUp={(e) => {
          const t = pageTap.current;
          if (t && t.id === e.pointerId) {
            pageTap.current = null;
            if (!isTap(t, { x: e.clientX, y: e.clientY })) return;
            if (t.tap.kind === "summary") pressLine(page.lineOf(t.tap.el));
            else goToSheet(t.tap.el);
            return;
          }
          controller.up(e.nativeEvent, handle);
        }}
        onPointerCancel={(e) => { if (pageTap.current?.id === e.pointerId) { pageTap.current = null; return; } controller.up(e.nativeEvent, handle); }}
        onLostPointerCapture={(e) => controller.lostCapture(e.nativeEvent, handle)}
        onPointerLeave={() => controller.leave()}
      />

      {reading && section.data.html && (
        <QuestionPreview key={reading.key} line={reading} lines={page.lines} root={contentRef}
          column={htmlPx(section.data.html)} css={section.data.html.css} topInset={p.topInset ?? 0}
          written={hiding.has(reading.n)} close={closePreview} expand={() => { closePreview(); page.toggle(reading.n); }} />
      )}

      {section.data.html && !sel && page.dividers.length > 0 && (
        <LessonDividers page={page} column={htmlPx(section.data.html)} zoom={p.zoom} pen={e => controller.down(e, handle)} />
      )}

      {page.lines.map((l) => l.open && l.wide && l.pages.length > 0 && (
        <BookBar key={l.key} line={l} zoom={p.zoom} topInset={p.topInset ?? 0} onClose={() => page.toggle(l.n)} />
      ))}

      {textboxes.map((tb) => (
        <TextBox
          key={tb.id}
          tb={tb}
          editing={p.editingTextId === tb.id}
          interactive={p.textMode}
          onEdit={() => p.setEditingTextId(tb.id)}
          onDone={() => p.setEditingTextId(null)}
          ink={ink}
          zoom={p.zoom}
        />
      ))}

      {feedback && section.data.kind === "problem" && (section.data.solution !== undefined || section.data.priorCorrection) && (
        <SolutionReveal solution={section.data.solution} prior={section.data.priorCorrection} gated={!!section.data.revealAfterAttempt} attempted={allStrokes.length + textboxes.length > 0} zoom={p.zoom}
          followUp={section.data.followUp} transferSectionId={section.data.transferMeta ? section.id : undefined} />
      )}

      {sel && (
        // The box is the drag handle: press anywhere in it (Pencil, mouse or finger) and move. It
        // stays mounted, just invisible, while dragging so it keeps the pointer capture.
        <div
          data-page-overlay
          className={`ink-grab absolute cursor-move touch-none rounded border-2 border-dashed border-blue-500/80 bg-blue-500/5 ${p.draggingIds ? "opacity-0" : ""}`}
          style={{ left: sel.box.minX, top: sel.box.minY, width: sel.box.maxX - sel.box.minX, height: sel.box.maxY - sel.box.minY }}
          onPointerDown={(e) => {
            e.stopPropagation();
            controller.grab(e.nativeEvent, handle, e.currentTarget);
          }}
          onPointerMove={(e) => controller.move(e.nativeEvent, handle)}
          onPointerUp={(e) => controller.up(e.nativeEvent, handle)}
          onPointerCancel={(e) => controller.up(e.nativeEvent, handle)}
          onLostPointerCapture={(e) => controller.lostCapture(e.nativeEvent, handle)}
          // Double-clicking a selected picture crops it.
          onDoubleClick={() => (p.canLasso?.("crop") ?? false) && p.onLassoAction?.("crop")}
          title="Drag to move, or a handle to resize"
        >
          {/* Kept mounted while resizing (hidden with the box), as the pressed one holds the pointer. */}
          {sel.ids.size > 0 && (
            <ResizeHandles w={sel.box.maxX - sel.box.minX} h={sel.box.maxY - sel.box.minY} zoom={p.zoom} onDown={(k, e) => controller.grabHandle(e.nativeEvent, handle, e.currentTarget, k)} />
          )}
          {p.selectionBar !== false && <div className="pointer-events-auto absolute -top-11 left-0 flex gap-1 rounded-xl bg-slate-900 p-1 text-sm text-white shadow-lg">
            <button className="rounded px-3 py-1 hover:bg-slate-700" onPointerDown={(e) => e.stopPropagation()} onClick={() => controller.deleteSelection()}>
              Delete
            </button>
            <button className="rounded px-3 py-1 hover:bg-slate-700" onPointerDown={(e) => e.stopPropagation()} onClick={() => controller.duplicateSelection(handle)}>
              Duplicate
            </button>
            {p.onLassoAction &&
              ([["copy", "Copy"], ["copyImage", "Copy image"], ["crop", "Crop"]] as const)
                .filter(([a]) => p.canLasso?.(a) ?? true)
                .map(([a, label]) => (
                  <button key={a} className="whitespace-nowrap rounded px-3 py-1 hover:bg-slate-700" onPointerDown={(e) => e.stopPropagation()} onClick={() => p.onLassoAction!(a)}>
                    {label}
                  </button>
                ))}
          </div>}
        </div>
      )}
      {p.sent && (
        // Tinted, edged in the accent: what goes with the next message, as the chat says. With the mouse
        // over the pages it becomes a border outside the page instead (globals.css .sent-band), so
        // a screenshot or a shared screen shows the page as it is.
        <div
          aria-hidden
          data-sent-to-ai
          data-page-overlay
          className={`sent-band pointer-events-none absolute inset-x-0 z-10 ${p.sentY0 === undefined ? "sent-band-whole" : ""}`}
          style={{ top: p.sentY0 ?? 0, height: (p.sentY1 ?? height) - (p.sentY0 ?? 0), "--sent-line": `${1 / p.zoom}px`, "--sent-out": `${4 / p.zoom}px` } as CSSProperties}
        />
      )}
      {p.ipadHere && (
        // Where the iPad is, just outside the page, so it never covers the writing.
        <div
          aria-hidden
          data-ipad-here
          data-page-overlay
          className="pointer-events-none absolute z-10 border-amber-500/65"
          style={{ inset: -7 / p.zoom, borderWidth: 1 / p.zoom, borderStyle: "solid", borderRadius: 8 / p.zoom }}
        />
      )}
      {cropImage && p.onCropDone && (
        <CropFrame
          key={cropImage.id}
          image={{ minX: cropImage.data.x, minY: cropImage.data.y, maxX: cropImage.data.x + cropImage.data.w, maxY: cropImage.data.y + cropImage.data.h }}
          initial={p.cropping!.initial}
          zoom={p.zoom}
          onDone={p.onCropDone}
        />
      )}
    </section>
    </div>
  );
});

// Repaints after a zoom run once the frame has painted, a few tiles per frame. A tile in view
// paints its new bitmap off screen and returns a swap; the swaps all run in one frame once every
// tile in view is ready, so the page sharpens in one step instead of tile by tile. Tiles off
// screen repaint in place, after those.
type Repaint = () => (() => void) | void;
const inView = new Set<Repaint>();
const offView = new Set<Repaint>();
const swaps = new Map<Repaint, () => void>();
let repaintScheduled = false;
let swapScheduled = false;
registerDebugProbe("Ink tiles", () => ({ queuedRepaints: inView.size + offView.size, waitingSwaps: swaps.size, warmingTiles: warmJobs(), cachedOutlines: pathCacheSize() }));
/** Tiles with up to this many strokes paint at once, outlines or not (a few ms at most). */
const WARM_SYNC_MAX = 32;

/** Queues `paint`; pass `discard` for a tile in view, whose paint returns its swap. */
function queueRepaint(paint: Repaint, discard?: () => void) {
  (discard ? inView : offView).add(paint);
  scheduleRepaints();
  return () => {
    inView.delete(paint);
    offView.delete(paint);
    if (swaps.delete(paint)) discard?.();
    scheduleSwaps(); // the other tiles in view may have been waiting on this one
  };
}

function scheduleRepaints() {
  if (repaintScheduled) return;
  repaintScheduled = true;
  requestAnimationFrame(() => setTimeout(runRepaints));
}

function runRepaints() {
  repaintScheduled = false;
  const end = performance.now() + 8;
  for (const queue of [inView, offView]) {
    for (const paint of queue) {
      queue.delete(paint);
      const swap = paint();
      if (swap) swaps.set(paint, swap);
      if (performance.now() > end) break;
    }
    if (performance.now() > end) break;
  }
  scheduleSwaps();
  if (inView.size || offView.size) scheduleRepaints();
}

function scheduleSwaps() {
  if (swapScheduled || inView.size || !swaps.size) return;
  swapScheduled = true;
  requestAnimationFrame(() => {
    swapScheduled = false;
    if (inView.size) return; // a new zoom queued more; they swap with those
    for (const swap of swaps.values()) swap();
    swaps.clear();
  });
}

interface TileProps {
  top: number;
  height: number;
  strokes: StrokeEntity[];
  zoom: number;
  hidden: Set<string> | null;
  controller: InkController;
}

// A stroke written in one tile leaves the other tiles of the section alone.
const sameTile = (a: TileProps, b: TileProps) =>
  a.top === b.top && a.height === b.height && a.zoom === b.zoom && a.hidden === b.hidden && a.controller === b.controller && sameVersions(a.strokes, b.strokes);

// Shared IntersectionObserver across all InkTile instances (avoids 20-40 separate observers).
const tileListeners = new WeakMap<Element, (visible: boolean) => void>();
let sharedTileIO: IntersectionObserver | null = null;
function getTileIO(): IntersectionObserver {
  if (!sharedTileIO) {
    // Half a screen of ink ready either side; every tile kept is a bitmap of up to ~37 MB.
    sharedTileIO = new IntersectionObserver((entries) => {
      for (const entry of entries) tileListeners.get(entry.target)?.(entry.isIntersecting);
    }, { rootMargin: "50% 0px" });
  }
  return sharedTileIO;
}

const InkTile = memo(function InkTile({ top, height, strokes, zoom, hidden, controller }: TileProps) {
  const holder = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const el = holder.current;
    if (!el) return;
    const io = getTileIO();
    tileListeners.set(el, setVisible);
    io.observe(el);
    return () => {
      tileListeners.delete(el);
      io.unobserve(el);
    };
  }, []);

  // What the bitmap currently shows, so a new stroke on top can be painted alone.
  const painted = useRef<{ strokes: StrokeEntity[]; scale: number; hidden: Set<string> | null } | null>(null);

  // A layout effect, so a tile that comes into view has its ink in the same frame.
  useLayoutEffect(() => {
    const c = canvas.current;
    const el = holder.current;
    if (!visible || !c || !el) {
      painted.current = null;
      return;
    }
    // Quarter steps: half steps drew 80% zoom at 2.0x for 1.6x, 56% more pixels.
    const scale = tileScale(zoom, window.devicePixelRatio || 1, renderFlag("quarterSteps"));
    const w = Math.round(PAGE_WIDTH * scale);
    const h = Math.round(height * scale);
    const shown = hidden ? strokes.filter((s) => !hidden.has(s.id)) : strokes;
    const done = (list: StrokeEntity[], started: number) => {
      painted.current = { strokes: shown, scale, hidden };
      recordSyncPaint(list, debugNow() - started);
      controller.ackPainted(list.map((s) => s.id));
    };
    const draw = (ctx: CanvasRenderingContext2D, list: StrokeEntity[]) => {
      ctx.setTransform(scale, 0, 0, scale, 0, -top * scale);
      paintStrokes(ctx, list);
    };
    // Compute delta once (shared between the fast-path check and paint()).
    const prev = painted.current;
    const cachedDelta = prev && prev.scale === scale && prev.hidden === hidden && c.width === w && c.height === h ? paintDelta(prev.strokes, shown) : null;
    const paint = () => {
      const started = debugNow();
      // Null once Safari's canvas memory is spent; skip rather than throw and take the page down.
      const ctx = c.getContext("2d");
      if (!ctx) return;
      if (!cachedDelta) {
        if (c.width !== w) c.width = w;
        if (c.height !== h) c.height = h;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, w, h);
      }
      draw(ctx, cachedDelta ?? shown);
      done(cachedDelta ?? shown, started);
    };
    if (!prev || prev.scale === scale) {
      // A stroke just drawn (its outline seeded at commit), a small tile, or one whose outlines are
      // ready paints now, in this frame. A big tile with outlines still to compute paints once
      // they are, computed a few ms per frame (tile-warm.ts).
      if (cachedDelta || shown.length <= WARM_SYNC_MAX || shown.every(hasCachedPath)) return void paint();
      return warmThenPaint(shown, paint, () => {
        const box = el.getBoundingClientRect();
        return box.bottom >= 0 && box.top <= window.innerHeight;
      });
    }
    // After a zoom the old bitmap still shows, stretched by CSS as it was during the pinch.
    // Repainting every tile right away blocks Safari from redrawing the page itself, which
    // flashes black, so the repaints are queued. Tiles off screen repaint in place; tiles in view
    // paint off screen first and swap in together (one extra bitmap each until then).
    const box = el.getBoundingClientRect();
    if (box.bottom < 0 || box.top > window.innerHeight) return queueRepaint(paint);
    let off: HTMLCanvasElement | null = null;
    const free = () => {
      if (off) off.width = off.height = 0;
      off = null;
    };
    return queueRepaint(() => {
      const started = debugNow();
      off = document.createElement("canvas");
      off.width = w;
      off.height = h;
      const octx = off.getContext("2d");
      if (!octx) {
        free();
        return paint();
      }
      draw(octx, shown);
      return () => {
        const ctx = c.getContext("2d");
        if (ctx && off) {
          if (c.width !== w) c.width = w;
          if (c.height !== h) c.height = h;
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.clearRect(0, 0, w, h);
          ctx.drawImage(off, 0, 0);
          done(shown, started);
        }
        free();
      };
    }, free);
  }, [visible, strokes, zoom, height, top, hidden, controller]);

  useEffect(() => {
    // Release the bitmap when scrolled away; Safari keeps canvas memory until resized.
    const c = canvas.current;
    return () => {
      if (c) {
        c.width = 0;
        c.height = 0;
      }
      painted.current = null;
    };
  }, [visible]);

  return (
    <div ref={holder} className="pointer-events-none absolute left-0" style={{ top, width: PAGE_WIDTH, height }}>
      {visible && <canvas ref={canvas} style={{ width: PAGE_WIDTH, height }} />}
    </div>
  );
}, sameTile);

function TextBox({ tb, editing, interactive, onEdit, onDone, ink, zoom }: { tb: TextBoxEntity; ink: PageInk; editing: boolean; interactive: boolean; onEdit: () => void; onDone: () => void; zoom: number }) {
  const drag = useRef<{ id: number; sx: number; sy: number; x: number; y: number } | null>(null);
  const [offset, setOffset] = useState<[number, number]>([0, 0]);
  const style = { left: tb.data.x + offset[0], top: tb.data.y + offset[1], width: tb.data.w, fontSize: tb.data.fontSize, color: tb.data.color };
  // Every section re-renders on zoom; don't re-run markdown and KaTeX for each text box then.
  const html = useMemo(() => renderMarkdown(tb.data.text), [tb.data.text]);

  if (editing) return <TextEditor tb={tb} style={style} onDone={onDone} />;

  return (
    <>
    <div
      data-textbox="1"
      data-textbox-id={tb.id}
      className={`textbox absolute z-10 rounded p-1 leading-snug ${interactive ? "cursor-move ring-1 ring-slate-300 hover:ring-blue-400" : "pointer-events-none"}`}
      style={style}
      onDoubleClick={onEdit}
      onPointerDown={(e) => {
        if (!interactive) return;
        e.stopPropagation();
        drag.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, x: 0, y: 0 };
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d || d.id !== e.pointerId) return;
        d.x = (e.clientX - d.sx) / zoom;
        d.y = (e.clientY - d.sy) / zoom;
        setOffset([d.x, d.y]);
      }}
      onPointerUp={async () => {
        const d = drag.current;
        drag.current = null;
        if (!d) return;
        if (Math.abs(d.x) < 3 && Math.abs(d.y) < 3) {
          setOffset([0, 0]);
          onEdit();
          return;
        }
        await putEntities([ink.stored({ ...tb, data: { ...tb.data, x: tb.data.x + d.x, y: tb.data.y + d.y } })]);
        setOffset([0, 0]);
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
    {/* A voice note from the phone (FT-033): its recording plays just below its line. */}
    {tb.data.audio && <audio controls preload="none" src={tb.data.audio} aria-label={tb.data.text} data-voice-note className="absolute z-10" style={{ left: tb.data.x, top: tb.data.y + tb.data.fontSize * 1.6 + 8, width: Math.max(240, tb.data.w) }} />}
    </>
  );
}

/** Mounted fresh for each edit, so the draft always starts from the saved text. */
function TextEditor({ tb, style, onDone }: { tb: TextBoxEntity; style: React.CSSProperties; onDone: () => void }) {
  const [draft, setDraft] = useState(tb.data.text);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    ref.current?.focus();
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el) {
      el.style.height = "0px";
      el.style.height = `${el.scrollHeight}px`;
    }
  }, [draft]);

  const save = async () => {
    onDone();
    if (!draft.trim()) {
      await setDeleted([tb.id], true);
      return;
    }
    if (draft !== tb.data.text) {
      await updateData<TextBoxData>(tb.id, (d) => ({ ...d, text: draft }));
      void logEvent(tb.notebookId, tb.parentId, "text_edit", { id: tb.id, length: draft.length });
    }
  };

  return (
    <textarea
      data-textbox="1"
      ref={ref}
      className="textbox-edit absolute z-20 resize-none rounded border border-blue-400 bg-white/90 p-1 leading-snug outline-none"
      style={style}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => {
        if (e.key === "Escape") (e.target as HTMLTextAreaElement).blur();
      }}
      placeholder="Type… ($LaTeX$ supported)"
    />
  );
}

/**
 * A problem's solution behind Reveal, on the page itself (FT-035): a floating card over the top
 * right of the page, above the ink. Revealing or hiding it moves nothing, so the working stays where
 * it was written. "No solution paired" when the import found none.
 */
/**
 * A problem page's answer, kept out of sight (FT-035): Reveal opens it. Practice from your
 * questions and review worksheets (FT-019, FT-041) wait for an attempt — ink or a note on the page —
 * or "Reveal anyway"; a worksheet's earlier correction opens on its own, so one page never spoils
 * another.
 */
export function SolutionReveal({ solution, prior, gated, attempted, zoom, followUp, transferSectionId }: { solution?: string; prior?: SectionData["priorCorrection"]; gated: boolean; attempted: boolean; zoom: number; followUp?: SectionData["followUp"]; transferSectionId?: string }) {
  const [open, setOpen] = useState<"solution" | "prior" | null>(null);
  // Whether the solution was looked at before the attempt was recorded (a delayed check, FT-027).
  const [peeked, setPeeked] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const html = useMemo(() => (open === "solution" && solution ? renderMarkdown(solution) : ""), [open, solution]);
  const stop = (e: ReactPointerEvent) => e.stopPropagation();
  const ask = (what: "solution" | "prior") => {
    if (open === what) return setOpen(null);
    if (gated && !attempted && !confirm) return setConfirm(true);
    setConfirm(false);
    setOpen(what);
    if (what === "solution") setPeeked(true);
  };
  const button = "pointer-events-auto rounded-lg border border-amber-200 bg-amber-50/95 px-2.5 py-1 text-xs font-medium text-amber-800 shadow-sm hover:bg-amber-100";
  return (
    <div data-page-overlay data-solution-reveal={open === "solution" ? "open" : "closed"} data-prior-reveal={open === "prior" ? "open" : "closed"} className="pointer-events-none absolute right-3 top-3 z-30 flex max-w-[60%] flex-col items-end gap-2" style={{ transform: `scale(${1 / Math.max(zoom, 0.5)})`, transformOrigin: "top right" }}>
      <div className="flex gap-1.5">
        {prior && (prior.cropSrc || prior.note) && (
          <button type="button" onPointerDown={stop} onClick={() => ask("prior")} aria-expanded={open === "prior"} className={button} data-compare-prior>
            {open === "prior" ? "Hide earlier correction" : "Compare with earlier correction"}
          </button>
        )}
        {solution ? (
          <button type="button" onPointerDown={stop} onClick={() => ask("solution")} aria-expanded={open === "solution"} className={button}>
            {open === "solution" ? "Hide solution" : "Reveal solution"}
          </button>
        ) : solution !== undefined && (
          <span className="rounded-lg border border-slate-200 bg-white/90 px-2.5 py-1 text-xs text-slate-500">No solution paired</span>
        )}
      </div>
      {confirm && (
        <div onPointerDown={stop} role="alert" className="pointer-events-auto rounded-lg border border-slate-200 bg-white/95 p-2 text-xs text-slate-700 shadow" data-reveal-gate>
          Try it first: write your attempt on the page. <button type="button" className="ml-1 font-medium text-amber-800 underline" onClick={() => setConfirm(false)}>OK</button>
          <span className="mx-1 text-slate-400">·</span>
          <button type="button" className="font-medium text-slate-600 underline" onClick={() => { setConfirm(false); setOpen("solution"); setPeeked(true); }}>Reveal anyway</button>
        </div>
      )}
      {open === "solution" && solution && (
        <div onPointerDown={stop} role="region" aria-label="Solution"
          className="prose-pad pointer-events-auto max-h-[480px] w-[380px] max-w-full overflow-auto rounded-xl border border-slate-200 bg-white/95 p-3 text-[14px] shadow-lg"
          dangerouslySetInnerHTML={{ __html: html }} />
      )}
      {followUp && <FollowUpRecord followUp={followUp} revealedBeforeSubmit={peeked} />}
      {transferSectionId && <TransferCheck sectionId={transferSectionId} />}
      {open === "prior" && prior && (
        <div onPointerDown={stop} role="region" aria-label="Earlier correction" data-prior-correction
          className="pointer-events-auto w-[420px] max-w-full space-y-2 rounded-xl border border-slate-200 bg-white/95 p-3 text-[14px] shadow-lg">
          {prior.cropSrc && <img src={prior.cropSrc} alt="Your earlier working" className="w-full rounded border border-slate-200" />}
          {prior.note && <p className="text-slate-700">{prior.note}</p>}
          {prior.sectionRef && <a className="text-xs text-brand-700 underline" href={`/notebook?id=${encodeURIComponent(prior.sectionRef.notebookId)}#section-${encodeURIComponent(prior.sectionRef.sectionId)}`}>Open the page it came from</a>}
        </div>
      )}
    </div>
  );
}
