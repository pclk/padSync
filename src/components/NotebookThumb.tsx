import { useEffect, useRef, useState } from "react";
import { liveChildren, liveSections } from "@/lib/store";
import { pdfThumbnail } from "@/lib/pdf";
import { pdfWidth } from "@/lib/pdf-meta";
import { isSlide } from "@/lib/slide-layout";
import { PAGE_WIDTH, type StrokeEntity } from "@/lib/types";
import { THUMB_HEIGHT, thumbnailStrokes, type ThumbStroke } from "@/lib/thumbnail";

interface Thumb {
  pdf: string | null;
  /** A slide's size on its page, which may be the left half of it. */
  slide?: { width: number; height: number };
  strokes: ThumbStroke[];
  /** The page is a PDF this device has no copy of yet; try again on the next visit. */
  partial?: boolean;
}

// Built thumbnails for this session, by notebook, tagged with the edit stamp they were built at,
// so returning to the library or re-sorting does not redo the work.
const built = new Map<string, { stamp: number; thumb: Thumb }>();

async function buildThumb(notebookId: string): Promise<Thumb> {
  const first = (await liveSections(notebookId))[0];
  if (!first) return { pdf: null, strokes: [] };
  const [strokes, pdf] = await Promise.all([
    liveChildren<StrokeEntity>(first.id, "stroke"),
    first.data.pdf ? pdfThumbnail(first.data.pdf) : null,
  ]);
  const page = first.data.pdf;
  return { pdf, slide: page && isSlide(first.data) ? { width: pdfWidth(page), height: page.height } : undefined, strokes: thumbnailStrokes(strokes), partial: !!page && !pdf };
}

// Shared IntersectionObserver across all visible library cards instead of one observer per card.
const thumbCallbacks = new WeakMap<Element, (visible: boolean) => void>();
let sharedObserver: IntersectionObserver | null = null;
function observeThumb(el: Element, cb: (visible: boolean) => void) {
  if (!sharedObserver && typeof IntersectionObserver !== "undefined") {
    sharedObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) thumbCallbacks.get(entry.target)?.(entry.isIntersecting);
      },
      { rootMargin: "200px 0px" },
    );
  }
  thumbCallbacks.set(el, cb);
  sharedObserver?.observe(el);
  return () => {
    thumbCallbacks.delete(el);
    sharedObserver?.unobserve(el);
  };
}

/**
 * A card preview of the notebook's first page: PDF page 1 (if this device has the file) under
 * its ink; on a book's tall `cover` that page fills it. Work starts only once the card is near the viewport and is redone when `stamp` (the
 * last-edited time) moves. Empty notebooks keep the dot paper.
 */
export function NotebookThumb({ notebookId, stamp, cover }: { notebookId: string; stamp: number | undefined; cover?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [thumb, setThumb] = useState<Thumb | null>(() => built.get(notebookId)?.thumb ?? null);

  useEffect(() => observeThumb(ref.current!, setVisible), []);

  useEffect(() => {
    if (!visible || stamp === undefined) return;
    if (built.get(notebookId)?.stamp === stamp) return; // already in state from mount
    let active = true;
    buildThumb(notebookId).then((t) => {
      if (t.partial) built.delete(notebookId);
      else built.set(notebookId, { stamp, thumb: t });
      if (active) setThumb(t);
    }, () => {});
    return () => { active = false; };
  }, [visible, notebookId, stamp]);

  const slide = !cover && thumb?.pdf && thumb.slide ? { url: thumb.pdf, ...thumb.slide } : undefined;
  const empty = !thumb || (!thumb.pdf && !thumb.strokes.length);
  return (
    <div ref={ref} className="absolute inset-0" data-thumb={empty ? "empty" : "page"}>
      {empty ? (
        <div className="absolute inset-0 bg-[radial-gradient(#d5dbe5_1px,transparent_1px)] [background-size:14px_14px]" />
      ) : (
        <>
          {/* A local blob URL, rendered from this device's copy of the PDF. */}
          {thumb.pdf && !slide && <img src={thumb.pdf} alt="" className="absolute inset-0 h-full w-full object-cover object-top" />}
          {(!!thumb.strokes.length || slide) && <ThumbInk strokes={thumb.strokes} slide={slide} />}
        </>
      )}
    </div>
  );
}

/** The top of a page in page units, so a slide and the ink on it line up; a slide's page shows its whole width. */
export function ThumbInk({ strokes, slide }: { strokes: ThumbStroke[]; slide?: { url: string; width: number; height: number } }) {
  return (
    <svg viewBox={`0 0 ${PAGE_WIDTH} ${THUMB_HEIGHT}`} preserveAspectRatio={`xMidYMin ${slide ? "meet" : "slice"}`} className="absolute inset-0 h-full w-full" aria-hidden="true">
      {slide && <image href={slide.url} width={slide.width} height={slide.height} preserveAspectRatio="none" />}
      {strokes.map((s) => (
        <path key={s.id} d={s.d} fill={s.color} style={s.highlighter ? { opacity: 0.32, mixBlendMode: "multiply" } : undefined} />
      ))}
    </svg>
  );
}
