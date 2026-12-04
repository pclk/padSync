// Taps on an HTML page's own controls (FT-036): the ink surface lies over the page and takes every
// pointer, so a finger or mouse press that lands on a disclosure (<summary>: a solution, a recall
// answer) or a "Work on it on its sheet" link is handed to it instead of the ink — if it lifts
// without moving, as a tap. The Pencil always writes: it never opens a solution by accident.

export type PageTap = { kind: "summary"; el: HTMLElement } | { kind: "origin"; el: HTMLElement };

/** The page control under a press, from the elements at that point (topmost first), within `page`. */
export function pageTapTarget(pointerType: string, under: Element[], page: Element | null): PageTap | null {
  if (pointerType === "pen" || !page) return null;
  for (const e of under) {
    if (!page.contains(e)) continue;
    const origin = e.closest<HTMLElement>("[data-open-origin]");
    if (origin && page.contains(origin)) return { kind: "origin", el: origin };
    const summary = e.closest<HTMLElement>("summary");
    if (summary && page.contains(summary) && summary.parentElement?.tagName === "DETAILS") return { kind: "summary", el: summary };
  }
  return null;
}

/** A press that lifted near where it went down: a tap, not a stroke. */
export const isTap = (down: { x: number; y: number }, up: { x: number; y: number }, slop = 8) => Math.hypot(up.x - down.x, up.y - down.y) <= slop;

/** Opens or closes the disclosure a summary belongs to. */
export function toggleDisclosure(summary: HTMLElement) {
  const d = summary.parentElement as HTMLDetailsElement;
  d.open = !d.open;
  return d.open;
}
