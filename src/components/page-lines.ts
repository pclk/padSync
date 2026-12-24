import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { InkController } from "@/ink/controller";
import type { ArtifactGeometry } from "@/lib/artifact-geometry";
import { askAgain, loadArtifact, type Artifact } from "@/lib/artifacts";
import { lineGeometry, measureLines, pageFolds, setOpen } from "@/lib/fold-sheet";
import { inkBoxes, PageInk, type PageRow } from "@/lib/page-ink";
import { closedLines, foldRowId, PageOpening, sheetRevision, type FoldLine } from "@/lib/page-opening";
import { newEntity, putEntities } from "@/lib/store";
import { db } from "@/lib/db";
import { PAGE_WIDTH, type FoldEntity, type SectionEntity } from "@/lib/types";
import { htmlPx } from "./SectionContent";

// A page's drop-downs, opened in the page (src/lib/page-opening.ts). Shown live, the page's own HTML opens
// them and is measured closed and all open, the two layouts PageOpening goes between; drawn from another
// device's artifact, those are the artifact and its fold sheet. Which are open is on `fold` rows, so a line
// opened here opens on every device.

interface Laid { closed: ArtifactGeometry; sheet: ArtifactGeometry | null }
export interface PageLines {
  opening: PageOpening | null;
  ink: PageInk;
  lines: FoldLine[];
  /** What the open lines of a page drawn from its artifact are drawn from. */
  sheet: Artifact | null;
  /** Something to say by a line, for a few seconds. */
  notice: { n: number; text: string } | null;
  toggle: (n: number) => void;
  /** The line a summary of the live page is. */
  lineOf: (summary: Element) => number;
}

const hasFolds = (g: ArtifactGeometry) => g.actions.some((a) => a.kind === "fold");
const NOT_HERE = "This line isn’t here yet. It opens once your Mac has prepared the page.";

export function usePageLines({ section, root, rows, foreign, questions, zoom, topInset, controller, shownRows }: {
  section: SectionEntity;
  /** The live page's column. */
  root: RefObject<HTMLDivElement | null>;
  rows: FoldEntity[];
  foreign: Artifact | null;
  questions: unknown;
  zoom: number;
  topInset: number;
  controller: InkController;
  /** Everything on the page, where it shows. */
  shownRows: RefObject<PageRow[]>;
}): PageLines {
  const body = section.data.html?.body;
  const live = !!body && !foreign;
  const [laid, setLaid] = useState<Laid | null>(null);
  const [sheet, setSheet] = useState<Artifact | null>(null);
  /** A line was pressed before any was ever opened: the page is laid out open to know what it holds. */
  const [asked, setAsked] = useState(false);
  const [stamp, setStamp] = useState(0);
  const [notice, setNotice] = useState<PageLines["notice"]>(null);
  const measure = asked || rows.length > 0;

  // The live page, measured again whenever its layout may have changed.
  useLayoutEffect(() => {
    const el = root.current;
    if (!el || !live) return;
    const next: Laid = measure ? measureLines(el) : { closed: lineGeometry(el), sheet: null };
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the page's layout, read once it's laid out
    setLaid((was) => (JSON.stringify(was) === JSON.stringify(next) ? was : next));
  }, [root, live, body, questions, zoom, stamp, measure]);

  // A page drawn from an artifact opens out of that artifact's fold sheet. One rewritten without the lines
  // that were open is its own: what's written on those shows where they were.
  const wanted = foreign ? foreign.revision : null;
  useEffect(() => {
    if (!foreign) return;
    let on = true;
    void (hasFolds(foreign.geometry) ? sheetRevision(foreign.revision).then(loadArtifact) : Promise.resolve(foreign)).then((s) => { if (on) setSheet(s); }).catch(() => {});
    return () => { on = false; };
  }, [foreign]);
  const [part, setPart] = useState(wanted);
  if (part !== wanted) { setPart(wanted); setSheet(null); }

  const closed = foreign ? foreign.geometry : live ? laid?.closed ?? null : null;
  const open = foreign ? sheet?.geometry ?? null : live ? laid?.sheet ?? null : null;
  const opening = useMemo(() => (closed && open ? new PageOpening(closed, open, rows.map((r) => ({ id: r.id, data: r.data }))) : null), [closed, open, rows]);
  const ink = useMemo(() => new PageInk(section.id, opening), [section.id, opening]);
  const lines = useMemo(() => {
    const all = opening?.lines() ?? (closed ? closedLines(closed) : []);
    // The page's own HTML has its markers.
    return foreign ? all : all.map((l) => ({ ...l, bare: false }));
  }, [opening, closed, foreign]);

  // The live page's lines, opened and closed as they're kept. Its height then is the opening's: any other
  // is a picture or a font that came in since it was measured.
  const settled = useRef({ height: 0, tries: 0 });
  useLayoutEffect(() => {
    const el = root.current;
    if (!el || !live) return;
    const now = new Set(opening?.lines().filter((l) => l.open).map((l) => l.key));
    setOpen(el, (key) => now.has(key), (key) => opening?.leadOf(key) ?? 0);
    const height = el.offsetHeight, off = opening && laid ? Math.abs(height - laid.closed.contentHeight - opening.grown) : 0;
    settled.current.height = height;
    if (off < 2) settled.current.tries = 0;
    else if (settled.current.tries++ < 3) setStamp((n) => n + 1);
  }, [root, live, opening, laid, body, questions, zoom, stamp]);
  useEffect(() => {
    const el = root.current;
    if (!el || !live) return;
    const ro = new ResizeObserver(() => { if (Math.abs(el.offsetHeight - settled.current.height) > 0.5) setStamp((n) => n + 1); });
    ro.observe(el);
    return () => ro.disconnect();
  }, [root, live]);

  // Opening or closing a line keeps what's being read where it is; closing a book's pages from inside them
  // comes back to their line.
  const pressed = useRef<number | null>(null);
  const before = useRef<PageOpening | null>(null);
  const page = useRef<HTMLElement | null>(null);
  const pageHeight = useRef(0);
  useLayoutEffect(() => {
    page.current = root.current?.closest("section") ?? null;
    const was = before.current, n = pressed.current, el = page.current;
    before.current = opening;
    if (!was || !opening || !el) return;
    const keys = (o: PageOpening) => o.lines().filter((l) => l.open).map((l) => l.key).join();
    if (keys(was) === keys(opening)) return;
    pressed.current = null;
    if (controller.selection?.sectionId === section.id) controller.setSelection(null);
    const box = el.getBoundingClientRect(), unit = box.width / PAGE_WIDTH, top = (topInset - box.top) / unit;
    // A page wholly above the window is kept out of the way by its slot (SectionSlot.tsx).
    if (top <= 0 || top >= pageHeight.current) return;
    const from = was.lines().find((l) => l.n === n), line = from && opening.lines().find((l) => l.n === n);
    let by: number;
    if (from && line && from.y > top) by = line.y - from.y;
    else if (line) by = line.y - 70 - top;
    else {
      const at = was.locate(top), y = opening.place(at.owner, at.y);
      by = (y ?? (opening.lines().findLast((l) => foldRowId(section.id, l.key) === at.owner)?.y ?? top) - 70) - top;
    }
    if (Math.abs(by) < 0.5) return;
    // Not the browser's own anchoring as well, which would move it twice.
    const html = document.documentElement;
    html.style.overflowAnchor = "none";
    window.scrollBy(0, by * unit);
    requestAnimationFrame(() => requestAnimationFrame(() => { html.style.overflowAnchor = ""; }));
  }, [opening, root, topInset, controller, section.id]);

  useLayoutEffect(() => { pageHeight.current = page.current?.offsetHeight ?? 0; });

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(t);
  }, [notice]);

  const { id: sectionId, notebookId } = section, html = section.data.html;
  const write = useCallback(async (o: PageOpening, n: number) => {
    if (!html) return;
    const heights = new Map<string, number>();
    for (const el of page.current?.querySelectorAll<HTMLElement>("[data-textbox-id]") ?? []) heights.set(el.dataset.textboxId!, el.offsetHeight);
    const data = o.toggled(n, inkBoxes(shownRows.current, heights), htmlPx(html));
    if (!data) return;
    const id = foldRowId(sectionId, data.key), row = (await db.entities.get(id)) as FoldEntity | undefined;
    pressed.current = n;
    await putEntities([row ? { ...row, data, deleted: 0 as const } : newEntity("fold", notebookId, sectionId, data, id)]);
  }, [html, sectionId, notebookId, shownRows]);

  // A line pressed before what it holds was known opens once it is.
  const waiting = useRef<number | null>(null);
  useEffect(() => {
    if (!opening || waiting.current === null) return;
    const n = waiting.current;
    waiting.current = null;
    void write(opening, n);
  }, [opening, write]);
  const toggle = (n: number) => {
    setNotice(null);
    if (opening) return void write(opening, n);
    waiting.current = n;
    if (!foreign) return setAsked(true);
    void sheetRevision(foreign.revision).then((rev) => { askAgain(rev); return loadArtifact(rev); }).then((s) => {
      if (s) return setSheet(s);
      waiting.current = null;
      setNotice({ n, text: NOT_HERE });
    });
  };
  const lineOf = (summary: Element) => (root.current ? pageFolds(root.current).indexOf(summary.parentElement as HTMLDetailsElement) : -1);
  return { opening, ink, lines, sheet: foreign ? sheet : null, notice, toggle, lineOf };
}
