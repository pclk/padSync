import { useEffect, useMemo, useRef } from "react";
import { scopeCss } from "@/lib/html-page";
import type { PageFold } from "@/lib/page-folds";
import { Icon } from "./Icons";

/** A drop-down's contents, styled as they are on its page. Drop-downs inside it open in place. */
export function FoldBody({ fold, css }: { fold: PageFold; css: string }) {
  const scoped = useMemo(() => scopeCss(css), [css]);
  return (
    <div className="html-page" data-fold-page>
      {scoped && <style>{scoped}</style>}
      <div data-fold-body className={fold.className} dangerouslySetInnerHTML={{ __html: fold.html }} />
    </div>
  );
}

/**
 * A page's open drop-down: a card over the page, under its summary. It lies above the ink, so it
 * scrolls and its own controls work, and it stays open while you write beside it: a book's exercise
 * can sit by the working. `x`, `y`, `width` and `maxHeight` are in the page's units.
 */
export function FoldCard({ fold, css, x, y, width, maxHeight, onClose, onOrigin }: {
  fold: PageFold;
  css: string;
  x: number;
  y: number;
  width: number;
  maxHeight: number;
  onClose: () => void;
  /** "Work on it on its sheet" was pressed inside the card. */
  onOrigin?: (el: HTMLElement) => void;
}) {
  const close = useRef(onClose);
  useEffect(() => { close.current = onClose; }, [onClose]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") close.current(); };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  return (
    <div
      role="region"
      aria-label={new DOMParser().parseFromString(fold.title, "text/html").body.textContent ?? ""}
      data-page-overlay
      data-fold-card
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        const origin = (e.target as Element).closest<HTMLElement>("[data-open-origin]");
        if (origin) onOrigin?.(origin);
      }}
      className="absolute z-20 flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white text-slate-800 shadow-xl"
      style={{ left: x, top: y, width, maxHeight }}
    >
      <div className="flex shrink-0 items-start gap-2 border-b border-slate-200 px-4 py-2">
        <div className="min-w-0 flex-1 text-[15px] font-semibold" dangerouslySetInnerHTML={{ __html: fold.title }} />
        <button type="button" aria-label="Close" className="-mr-2 grid size-8 shrink-0 place-items-center rounded-lg text-slate-500 hover:bg-slate-100" onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      <div className="min-h-0 overflow-auto overscroll-contain"><FoldBody fold={fold} css={css} /></div>
    </div>
  );
}
