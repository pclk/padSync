import { useEffect, useRef, useState } from "react";
import type { FoldLine } from "@/lib/page-opening";
import { PAGE_WIDTH } from "@/lib/types";

const HEIGHT = 40, GAP = 10;

/**
 * Under the notebook's bar while the window is inside a book's pages opened in the page, and only then:
 * which book, its pages to jump between, and Close, which goes back to the line they're behind.
 * NotebookBookBar.swift (the Mac app) and BookBar.swift (the iPad) are the same.
 */
export function BookBar({ line, zoom, topInset, onClose }: { line: FoldLine; zoom: number; topInset: number; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  /** The y of the row of pages in view, or null outside them. */
  const [at, setAt] = useState<number | null>(null);
  useEffect(() => {
    let frame = 0;
    const read = () => {
      frame = 0;
      const box = ref.current?.getBoundingClientRect();
      if (!box) return;
      const top = topInset + HEIGHT;
      const inside = box.top <= topInset + 1 && box.bottom > top + 60;
      // Two across: the row whose half is past the top.
      const y = ((top + window.innerHeight) / 2 - box.top - HEIGHT - GAP) / (box.width / PAGE_WIDTH);
      setAt(inside ? line.pages.reduce((a, p) => (p.y <= y ? Math.max(a, p.y) : a), line.pages[0]?.y ?? 0) : null);
    };
    const later = () => { frame ||= requestAnimationFrame(read); };
    read();
    window.addEventListener("scroll", later, { passive: true });
    window.addEventListener("resize", later);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", later);
      window.removeEventListener("resize", later);
    };
  }, [line, topInset, zoom]);
  const go = (y: number) => {
    const box = ref.current?.getBoundingClientRect();
    if (box) window.scrollBy(0, box.top + y * (box.width / PAGE_WIDTH) - topInset);
  };
  // From a bar's height above the opening, so the bar is over its line when the first pages are under it.
  const above = (HEIGHT + GAP) / zoom;
  return (
    <div ref={ref} data-page-overlay className="pointer-events-none absolute inset-x-0 z-30" style={{ top: line.top - above, height: line.height + above }}>
      {at !== null && (
        <div role="toolbar" aria-label={line.title} data-book-bar onPointerDown={(e) => e.stopPropagation()}
          className="pointer-events-auto sticky flex items-center gap-3 border-b border-slate-200 bg-white pl-4 pr-2 text-[13px] text-slate-800 shadow-sm"
          style={{ top: topInset, height: HEIGHT, zoom: 1 / zoom }}>
          <span className="min-w-0 flex-1 truncate font-semibold" title={line.title}>{line.title}</span>
          <span className="flex max-w-[60%] items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
            {line.pages.map((p, i) => (
              <button key={i} type="button" aria-label={`Book page ${p.p}`} aria-current={p.y === at || undefined} onClick={() => go(p.y)}
                className={`h-7 min-w-8 shrink-0 rounded-md px-1.5 tabular-nums ${p.y === at ? "bg-brand-50 font-semibold text-brand-700" : "text-slate-500 hover:bg-slate-100"}`}>
                {p.p}
              </button>
            ))}
          </span>
          <button type="button" onClick={onClose} title="Close the book’s pages and go back to their line" className="h-7 shrink-0 rounded-md px-2.5 font-medium text-slate-700 hover:bg-slate-100">Close</button>
        </div>
      )}
    </div>
  );
}
