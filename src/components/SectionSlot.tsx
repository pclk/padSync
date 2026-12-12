import { memo, useCallback, useLayoutEffect, useRef, type ReactNode } from "react";

/**
 * A section's place in the notebook column (PS-107). Mounted, it holds the SectionView and notes its
 * height; away from the screen it is an empty box of that height (or the section's own minimum
 * before it was ever measured), so the column, scrolling and jumps stay where they were.
 *
 * `scale`: layout pixels per notebook unit (the zoom when each section scales itself, else 1).
 * Heights are kept in notebook units so a zoom change doesn't invalidate them.
 */
export const SectionSlot = memo(function SectionSlot({ id, mounted, scale, estimate, heights, register, topInset, children }: {
  id: string;
  mounted: boolean;
  scale: number;
  /** The section's height before it was ever measured, in notebook units. */
  estimate: number;
  heights: Map<string, number>;
  register: (id: string, el: HTMLElement | null) => void;
  /** Where the visible area starts (under the toolbar), for keeping the page still. */
  topInset: number;
  children?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const setRef = useCallback((el: HTMLDivElement | null) => {
    ref.current = el;
    register(id, el);
  }, [id, register]);
  const scaleRef = useRef(scale);
  useLayoutEffect(() => { scaleRef.current = scale; }, [scale]);
  // The height last seen, across mounting: the placeholder's, then the section's.
  const lastH = useRef<number | null>(null);
  const lastScale = useRef(scale);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (!mounted) { lastH.current = el.offsetHeight; lastScale.current = scaleRef.current; return; }
    // A page mounting again first lays out at its minimum height and grows as its content measures
    // in: hold it at the height it had, so nothing below jumps and a follow aimed meanwhile lands.
    const known = heights.get(id);
    let holding = known !== undefined;
    if (holding) el.style.minHeight = `${known! * scaleRef.current}px`;
    const release = () => { holding = false; el.style.minHeight = ""; };
    const holdTimer = setTimeout(() => { if (holding) { release(); note(); } }, 1000);
    const note = () => {
      // The section's own height, not the hold's (the child's offsetHeight would be unzoomed).
      let own = el.offsetHeight;
      if (holding) {
        el.style.minHeight = "";
        own = el.offsetHeight;
        el.style.minHeight = `${known! * scaleRef.current}px`;
      }
      if (holding && own >= known! * scaleRef.current - 1) release();
      if (holding) return;
      const h = el.offsetHeight;
      if (h > 0) heights.set(id, h / scaleRef.current);
      // A zoom moves everything, and the editor keeps its place itself then.
      const delta = lastH.current === null || lastScale.current !== scaleRef.current ? 0 : h - lastH.current;
      lastH.current = h;
      lastScale.current = scaleRef.current;
      // A section above the screen grew or shrank as it mounted or measured in: without the
      // browser's scroll anchoring (Safari), keep what's on screen still.
      if (delta && !anchors() && el.getBoundingClientRect().bottom <= topInset) window.scrollBy(0, delta);
    };
    note();
    const ro = new ResizeObserver(note);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => { ro.disconnect(); clearTimeout(holdTimer); el.style.minHeight = ""; };
  }, [id, mounted, heights, topInset]);

  return (
    <div ref={setRef} data-section-slot={id} className="shrink-0" style={mounted ? undefined : { height: (heights.get(id) ?? estimate) * scale }}>
      {mounted ? children : null}
    </div>
  );
});

let anchoring: boolean | undefined;
/** Whether the browser keeps the page still itself when content above the screen changes size. */
function anchors() {
  anchoring ??= typeof CSS !== "undefined" && CSS.supports("overflow-anchor", "auto");
  return anchoring;
}
