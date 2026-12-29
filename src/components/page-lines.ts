import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { spaceBlocks } from "@/lib/lesson-blocks";
import { AUTO_SPACE_KEY, growth, lessonCuts, questionRules, resizeSpace, type Divider } from "@/lib/lesson-spacing";
import { PAPER_PATTERNS } from "@/lib/paper";
import { dataBox } from "@/ink/geometry";
import type { StrokeData } from "@/lib/types";
import type { InkController } from "@/ink/controller";
import type { ArtifactGeometry } from "@/lib/artifact-geometry";
import { loadArtifact, type Artifact } from "@/lib/artifacts";
import { liveSheet, lineGeometry, measureLines, pageFolds, setOpen, type LiveSheet } from "@/lib/fold-sheet";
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
  dividers: Divider[];
  lineHeight: number;
  resize: (d: Divider, delta?: number) => void;
  afterPen: (data: StrokeData) => void;
  spacingError: number | null;
  /** What the open lines of a page drawn from its artifact are drawn from: its fold sheet, or this page's
   *  own HTML when no device has made one. */
  sheet: Artifact | LiveSheet | null;
  toggle: (n: number) => void;
  /** The line a summary of the live page is. */
  lineOf: (summary: Element) => number;
}

const hasFolds = (g: ArtifactGeometry) => g.actions.some((a) => a.kind === "fold");

/** Opens the lines that a page's `fold` row's contents are behind, if the page is shown (page history). */
export const showLine = (sectionId: string, row: string) => showing.get(sectionId)?.(row);
const showing = new Map<string, (row: string) => void>();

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
  /** Undefined until it's known whether there is one. */
  const [made, setMade] = useState<Artifact | null | undefined>(undefined);
  const [own, setOwn] = useState<LiveSheet | null>(null);
  /** A line was pressed before any was ever opened: the page is laid out open to know what it holds. */
  const [asked, setAsked] = useState(false);
  const [stamp, setStamp] = useState(0);
  const measure = asked || rows.length > 0;

  // The live page, measured again whenever its layout may have changed.
  useLayoutEffect(() => {
    const el = root.current;
    if (!el || !live) return;
    spaceBlocks(el, []);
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
    void (hasFolds(foreign.geometry) ? sheetRevision(foreign.revision).then(loadArtifact) : Promise.resolve(foreign)).catch(() => null).then((s) => { if (on) setMade(s); });
    return () => { on = false; };
  }, [foreign]);
  const [part, setPart] = useState(wanted);
  if (part !== wanted) { setPart(wanted); setMade(undefined); setOwn(null); }

  // No device has made it: what the lines hold comes from this page's own HTML, laid out behind the artifact.
  const lay = !!foreign && !!body && made === null && measure;
  useLayoutEffect(() => {
    const el = root.current;
    if (!el || !lay) return;
    let on = true;
    const read = () => { if (on) setOwn(liveSheet(el)); };
    read();
    // Its pictures have no height until they're here.
    const coming = [...el.querySelectorAll("img")].filter((i) => !i.complete);
    if (coming.length) void Promise.allSettled(coming.map((i) => i.decode())).then(read);
    return () => { on = false; };
  }, [root, lay, body, questions]);
  const sheet = made ?? (lay ? own : null);

  const closed = foreign ? foreign.geometry : live ? laid?.closed ?? null : null;
  const open = foreign ? sheet?.geometry ?? null : live ? laid?.sheet ?? null : null;
  const column = section.data.html && htmlPx(section.data.html);
  const opening = useMemo(() => (closed && open ? new PageOpening(closed, open, rows.map((r) => ({ id: r.id, data: r.data })), column) : null), [closed, open, rows, column]);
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
    spaceBlocks(el, opening?.dividers ?? []);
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
    if (keys(was) === keys(opening) && JSON.stringify(was.dividers) === JSON.stringify(opening.dividers)) return;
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

  const { id: sectionId, notebookId } = section, html = section.data.html;
  const dividers = useMemo<Divider[]>(() => {
    if (opening || !closed || !html) return opening?.dividers ?? [];
    const cuts = lessonCuts(closed), rules = questionRules(closed, cuts);
    return cuts.map((c, i) => ({ ...c, y: c.at, space: 0, keep: [], ...(rules[i] === undefined ? {} : { rule: c.at + rules[i] }) }));
  }, [opening, closed, html]);
  const [spacingError, setSpacingError] = useState<number | null>(null);
  const template = section.data.template;
  const lineHeight = template === "graph" ? 20 : template === "music" || template === "handwriting" ? 36 : PAPER_PATTERNS[template]?.tile?.h ?? 36;
  const resize = (d: Divider, delta?: number) => {
    if (!html || controller.isDrawing() || !dividers.includes(d)) return;
    const heights = new Map<string, number>();
    for (const el of page.current?.querySelectorAll<HTMLElement>("[data-textbox-id]") ?? []) heights.set(el.dataset.textboxId!, el.offsetHeight);
    const data = resizeSpace(d, inkBoxes(shownRows.current, heights), htmlPx(html), lineHeight, delta);
    if (data.space === d.space + (d.used ?? 0) && (data.keep?.length ?? 0) === d.keep.length) return;
    setSpacingError(null);
    const id = foldRowId(sectionId, data.key);
    const old = rows.find(r => r.id === id);
    void putEntities([old ? { ...old, data } : newEntity("fold", notebookId, sectionId, data, id)]).catch(() => setSpacingError(d.y));
  };
  const afterPen = (data: StrokeData) => {
    if (!html || !dividers.length || data.tool !== "pen" || data.input !== "pen") return;
    try { if (localStorage.getItem(AUTO_SPACE_KEY) === "false") return; } catch { /* no preference */ }
    const box = dataBox(data), start = data.pts[1];
    if (box.minX < htmlPx(html)) return;
    const request = growth(dividers, opening?.locate(start, undefined, data.pts[0]).owner ?? "", start, box.maxY, lineHeight);
    if (request) resize(request.d, request.delta);
  };
  const write = useCallback(async (o: PageOpening, n: number) => {
    if (!html) return;
    const heights = new Map<string, number>();
    for (const el of page.current?.querySelectorAll<HTMLElement>("[data-textbox-id]") ?? []) heights.set(el.dataset.textboxId!, el.offsetHeight);
    const data = o.toggled(n, inkBoxes(shownRows.current, heights), htmlPx(html));
    if (!data) return;
    const paper = o.roomForToggle(n);
    const updates = await Promise.all((paper ? [paper, data] : [data]).map(async data => {
      const id = foldRowId(sectionId, data.key), row = (await db.entities.get(id)) as FoldEntity | undefined;
      return row ? { ...row, data, deleted: 0 as const } : newEntity("fold", notebookId, sectionId, data, id);
    }));
    pressed.current = n;
    await putEntities(updates);
  }, [html, sectionId, notebookId, shownRows]);

  // A line pressed before what it holds was known opens once it is; so do the ones around what's to be shown.
  const waiting = useRef<number | null>(null);
  const toShow = useRef<string | null>(null);
  const showNext = useCallback((o: PageOpening) => {
    const n = toShow.current === null ? null : o.nextToOpen(toShow.current);
    if (n === null) toShow.current = null;
    else void write(o, n);
  }, [write]);
  useEffect(() => {
    if (!opening) return;
    const n = waiting.current;
    waiting.current = null;
    if (n !== null) void write(opening, n);
    else showNext(opening);
  }, [opening, write, showNext]);
  useEffect(() => {
    const show = (row: string) => { toShow.current = row; if (opening) showNext(opening); };
    showing.set(sectionId, show);
    return () => { if (showing.get(sectionId) === show) showing.delete(sectionId); };
  }, [sectionId, opening, showNext]);
  const toggle = (n: number) => {
    if (opening) return void write(opening, n);
    waiting.current = n;
    setAsked(true);
  };
  const lineOf = (summary: Element) => (root.current ? pageFolds(root.current).indexOf(summary.parentElement as HTMLDetailsElement) : -1);
  return { opening, ink, lines, dividers, lineHeight, resize, afterPen, spacingError, sheet: foreign ? sheet : null, toggle, lineOf };
}
