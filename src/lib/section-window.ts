// Which of a notebook's sections the editor mounts (PS-107). Every section keeps a slot in the
// column, the height it last measured, so scrolling and jumping work everywhere; only the slots
// near the screen hold a SectionView, with its ink, text box and picture queries.

/** How far beyond the screen, above and below, sections are mounted ahead of scrolling to them. */
export const WINDOW_MARGIN_PX = 1600;
/** Neighbours mounted either side of a pinned section (a jump target, the page the iPad is on). */
export const PIN_NEIGHBOURS = 1;
/** Sections mounted before the first measurement: from the saved place, or the top. */
export const INITIAL_SECTIONS = 4;

/**
 * The sections to mount: those near the screen, and each pinned one with its neighbours, in
 * notebook order. `pinned` holds the current page, a selection's or crop's page, the iPad's page,
 * a jump target; missing ids are ignored.
 */
export function mountedSections(order: readonly string[], near: ReadonlySet<string>, pinned: Iterable<string | null | undefined>): Set<string> {
  const index = new Map(order.map((id, i) => [id, i]));
  const out = new Set<string>();
  for (const id of near) if (index.has(id)) out.add(id);
  for (const id of pinned) {
    const i = id == null ? undefined : index.get(id);
    if (i === undefined) continue;
    for (let j = Math.max(0, i - PIN_NEIGHBOURS); j <= Math.min(order.length - 1, i + PIN_NEIGHBOURS); j++) out.add(order[j]);
  }
  return out;
}

/** What to mount before anything has been measured: around the saved place, else the first pages. */
export function initialNear(order: readonly string[], savedSectionId?: string | null): Set<string> {
  const at = savedSectionId ? order.indexOf(savedSectionId) : -1;
  const start = at < 0 ? 0 : Math.max(0, at - 1);
  return new Set(order.slice(start, start + INITIAL_SECTIONS));
}
