import { useEffect, type RefObject } from "react";

// Keeps scrolling inside an overlay (the side panel) from reaching the page behind it. The notebook scrolls the
// window, and a fixed panel passes on every wheel or swipe it doesn't use: over its header and tabs, or once the
// list under the pointer reaches its end. Here a gesture scrolls whatever list inside the panel can still move
// that way, and otherwise stops at the panel. A trackpad pinch (ctrl+wheel) stops there too, so it doesn't zoom
// the notebook.

/** Whether `el` can scroll further by (dx, dy): it overflows that way, allows scrolling, and isn't at that end. */
function canScroll(el: HTMLElement, dx: number, dy: number) {
  const style = getComputedStyle(el);
  const scrollable = (overflow: string) => overflow === "auto" || overflow === "scroll" || overflow === "overlay";
  if (dy && scrollable(style.overflowY) && el.scrollHeight > el.clientHeight + 1) {
    if (dy < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true;
  }
  if (dx && scrollable(style.overflowX) && el.scrollWidth > el.clientWidth + 1) {
    if (dx < 0 ? el.scrollLeft > 0 : el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true;
  }
  return false;
}

/** True when some element from `target` up to `root` can take this scroll. */
export function scrollsInside(target: EventTarget | null, root: HTMLElement, dx: number, dy: number) {
  // the main direction only, so a slightly diagonal swipe down a list isn't refused for its sideways part
  const [x, y] = Math.abs(dx) > Math.abs(dy) ? [dx, 0] : [0, dy];
  for (let el = target instanceof Element ? target : null; el && el !== root.parentElement; el = el.parentElement) {
    if (el instanceof HTMLElement && canScroll(el, x, y)) return true;
    if (el === root) break;
  }
  return false;
}

export function useContainScroll(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (!scrollsInside(e.target, root, e.deltaX, e.deltaY)) e.preventDefault();
    };
    let last: { x: number; y: number } | null = null;
    const onTouchStart = (e: TouchEvent) => {
      last = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!last || e.touches.length !== 1 || !e.cancelable) return;
      const t = e.touches[0];
      // a finger moving up scrolls the content down
      const dx = last.x - t.clientX;
      const dy = last.y - t.clientY;
      last = { x: t.clientX, y: t.clientY };
      if ((dx || dy) && !scrollsInside(e.target, root, dx, dy)) e.preventDefault();
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    root.addEventListener("touchstart", onTouchStart, { passive: true });
    root.addEventListener("touchmove", onTouchMove, { passive: false });
    return () => {
      root.removeEventListener("wheel", onWheel);
      root.removeEventListener("touchstart", onTouchStart);
      root.removeEventListener("touchmove", onTouchMove);
    };
  }, [ref]);
}
