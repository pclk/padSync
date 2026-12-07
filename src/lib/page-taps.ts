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

/**
 * Opens or closes the disclosure a summary belongs to, without moving the page (docs/native-app-plan.md
 * §6.5): its content goes into a card that floats under the summary (`[data-reveal-card]`,
 * globals.css), so the details element is as tall open as closed. One that started open keeps the
 * room it took, so closing it moves nothing either. Ink above, inside and below stays attached.
 */
export function toggleDisclosure(summary: HTMLElement) {
  const d = summary.parentElement as HTMLDetailsElement;
  if (!d.querySelector(":scope > [data-reveal-card]")) {
    if (d.open) d.style.minHeight = `${d.offsetHeight}px`;
    const card = d.ownerDocument.createElement("div");
    card.setAttribute("data-reveal-card", "");
    for (const c of [...d.childNodes]) if (c !== summary) card.append(c);
    d.append(card);
    d.setAttribute("data-fixed-reveal", "");
  }
  d.open = !d.open;
  return d.open;
}
