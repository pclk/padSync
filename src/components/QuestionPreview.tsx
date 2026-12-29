import { useLayoutEffect, useRef, type RefObject } from "react";
import { createPortal } from "react-dom";
import { foldTitle, pageFolds } from "@/lib/fold-sheet";
import { scopeCss } from "@/lib/html-page";
import { REPLY } from "@/lib/lesson-spacing";
import type { FoldLine } from "@/lib/page-opening";
import { PAGE_WIDTH } from "@/lib/types";
import { Icon } from "./Icons";

/** Read the already sanitised, typeset contents in a separate scroll area. Never open the
 * original details, even briefly. The page and the pad beside it keep their coordinates. */
export function QuestionPreview({ line, lines, root, column, css, topInset, written, close, expand }: {
  line: FoldLine; lines: FoldLine[]; root: RefObject<HTMLDivElement | null>; column: number;
  css: string; topInset: number; written: boolean; close: () => void; expand: () => void;
}) {
  const card = useRef<HTMLDivElement>(null), body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const here = body.current, el = root.current;
    if (!here || !el) return;
    const source = pageFolds(el)[line.n];
    if (!source || foldTitle(source) !== line.title) {
      here.textContent = "Open in page to read this item.";
      return;
    }
    const copy = source.cloneNode(true) as HTMLDetailsElement;
    copy.querySelector(":scope > summary")?.remove();
    here.replaceChildren(...copy.childNodes);
    here.className = source.className;
  }, [line, root]);

  useLayoutEffect(() => {
    const node = card.current, page = root.current?.closest("section");
    if (!node || !page) return;
    // Keep an adjacent Hint and Answer accessible so the reader can switch with one tap.
    const pair = lines.filter(l => REPLY.test(l.title) && l.y <= line.y + line.h + 10 && l.y + l.h >= line.y - 10);
    const start = Math.min(...pair.map(l => l.y)), end = Math.max(...pair.map(l => l.y + l.h));
    const place = () => {
      const box = page.getBoundingClientRect(), unit = box.width / PAGE_WIDTH;
      const y = box.top + start * unit - 6, below = box.top + end * unit + 6;
      const left = Math.max(8, box.left + 12 * unit), right = Math.min(innerWidth - 8, box.left + (column - 12) * unit);
      const above = y - topInset - 8, room = innerHeight - below - 8;
      if (right <= left || below < topInset || y > innerHeight) { close(); return; }
      const up = room < Math.min(280, node.scrollHeight) && above > room;
      node.style.left = left + "px";
      node.style.width = Math.min(700, right - left) + "px";
      node.style.maxHeight = Math.max(100, Math.min(innerHeight * 0.65, up ? above : room)) + "px";
      node.style.top = (up ? y : below) + "px";
      node.style.transform = up ? "translateY(-100%)" : "";
    };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("keydown", key);
    };
  }, [line, lines, root, column, topInset, close]);

  return createPortal(
    <div ref={card} role="region" aria-label={line.title} data-question-preview data-page-overlay
      className="fixed z-40 flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white text-slate-800 shadow-lg">
      <div className="flex shrink-0 items-center gap-2 border-b border-slate-100 pl-4 pr-1 text-sm">
        <strong className="min-w-0 flex-1 truncate">{line.title}</strong>
        <button type="button" className="min-h-11 font-medium text-blue-700 hover:underline" onClick={expand}>
          {written ? "Open with notes" : "Open in page"}
        </button>
        <button type="button" className="grid size-11 shrink-0 place-items-center rounded-lg hover:bg-slate-100" aria-label="Close preview" onClick={close}><Icon name="x" /></button>
      </div>
      <div className="min-h-0 overflow-auto overscroll-contain">
        <div className="html-page" style={{ padding: "12px 16px", overflow: "auto" }}>
          <style>{scopeCss(css, "[data-question-preview] .html-page")}</style>
          <div ref={body} />
        </div>
      </div>
    </div>, document.body);
}
