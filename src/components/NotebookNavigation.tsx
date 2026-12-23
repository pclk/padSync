import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import type { SectionEntity } from "@/lib/types";
import { DESKTOP_BAR_H, MAX_ZOOM, MIN_ZOOM } from "@/lib/notebook-viewport";
import { Icon } from "./Icons";
import { NotebookGlyph } from "./NotebookGlyph";
import { SyncBadge } from "./SyncBadge";
import { usePopover } from "./chat/Popover";

export interface PageNavigation {
  title: string;
  sections: SectionEntity[];
  current: number;
  label(index: number): string;
  jump(id: string): void;
  returnToPlace?: () => void;
}

export function matchingPages(labels: string[], query: string) {
  const term = query.trim().toLocaleLowerCase();
  const page = /^\d+$/.test(term) ? Number(term) - 1 : -1;
  const matches: number[] = [];
  if (page >= 0 && page < labels.length) matches.push(page);
  labels.forEach((label, i) => {
    if (i !== page && label.toLocaleLowerCase().includes(term)) matches.push(i);
  });
  return matches;
}

function PageResults({ nav, go }: { nav: PageNavigation; go(index: number): void }) {
  const [query, setQuery] = useState("");
  const results = matchingPages(nav.sections.map((_, i) => nav.label(i)), query);
  const current = nav.current;
  const container = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = container.current;
    if (!list) return;
    const active = list.querySelector<HTMLElement>("[aria-current]");
    list.scrollTop = !query && active ? active.offsetTop - list.clientHeight / 2 + active.clientHeight / 2 : 0;
  }, [query, current]);
  return (
    <div role="dialog" aria-label="Find a page" className="fixed top-16 left-1/2 w-80 max-w-[94vw] -translate-x-1/2 rounded-2xl border border-slate-200 bg-white p-2 text-sm shadow-lift">
      <div className="truncate px-2 pt-1 pb-2 font-semibold sm:hidden">{nav.title}</div>
      <form className="m-1 mb-2 flex items-center gap-2 rounded-xl bg-slate-100 px-3 text-slate-500 focus-within:ring-2 focus-within:ring-brand-500"
        onSubmit={event => { event.preventDefault(); if (query.trim() && results.length) go(results[0]); }}>
        <Icon name="search" />
        <input autoFocus={window.matchMedia("(pointer: fine)").matches} type="search" aria-label="Page number or title" placeholder="Page number or title" className="h-10 min-w-0 flex-1 bg-transparent text-slate-900 outline-none"
          value={query} onChange={event => setQuery(event.target.value)} />
      </form>
      <div ref={container} className="relative max-h-[min(50dvh,24rem)] overflow-y-auto overscroll-contain">
        {!results.length && <p className="p-4 text-center text-slate-500">No matching pages</p>}
        {results.map(i => (
          <button key={nav.sections[i].id} aria-current={i === nav.current ? "page" : undefined}
            className="flex min-h-11 w-full items-center gap-3 rounded-xl px-2 text-left text-slate-700 hover:bg-slate-100 aria-[current=page]:bg-brand-50 aria-[current=page]:text-brand-700"
            onClick={() => go(i)}>
            <span className={`grid h-8 min-w-7 place-items-center rounded-md text-xs font-semibold tabular-nums ${i === nav.current ? "bg-brand-600 text-on-accent" : "bg-slate-100"}`}>{i + 1}</span>
            <span className="truncate">{nav.label(i)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function PagePicker({ nav, touch = false, quiet = false }: { nav: PageNavigation; touch?: boolean; quiet?: boolean }) {
  const { ref, open, setOpen } = usePopover();
  const go = (index: number) => {
    const page = nav.sections[index];
    if (!page) return;
    // Focus left in a bar that hides itself would hold it over the page just asked for.
    if (open && !quiet) ref.current?.querySelector<HTMLElement>("[data-popover-trigger]")?.focus({ preventScroll: true });
    setOpen(false);
    nav.jump(page.id);
  };
  const count = nav.sections.length;
  const label = `Page ${nav.current + 1} of ${count}`;
  if (!count) return null;
  return (
    <div ref={ref} className="flex shrink-0 items-center gap-0.5 rounded-xl bg-slate-100 p-0.5">
      {nav.returnToPlace && <button className="icon-btn size-8 pointer-coarse:size-11" title="Return to last position" aria-label="Return to last position" onClick={nav.returnToPlace}><NotebookGlyph name="back" /></button>}
      {!touch && <button className="icon-btn size-8 max-md:hidden" aria-label="Previous page" disabled={nav.current <= 0} onClick={() => go(nav.current - 1)}><Icon name="back" /></button>}
      <button data-popover-trigger aria-label={label} title="Find a page by number or title" aria-expanded={open} aria-haspopup="dialog"
        className="flex h-8 items-center gap-1 rounded-lg px-1.5 text-xs sm:gap-1.5 sm:px-2 font-semibold tabular-nums hover:bg-white pointer-coarse:h-11"
        onClick={() => setOpen(!open)}>
        <NotebookGlyph name="pages" className="text-lg text-brand-700 max-[480px]:hidden" />
        <span>{nav.current + 1}</span><span className="text-slate-500 max-[380px]:hidden">/ {count}</span>
        <Icon name="chevronDown" />
      </button>
      {!touch && <button className="icon-btn size-8 max-md:hidden" aria-label="Next page" disabled={nav.current + 1 >= count} onClick={() => go(nav.current + 1)}><Icon name="chevronRight" /></button>}
      {open && <PageResults nav={nav} go={go} />}
    </div>
  );
}

function ZoomMenu({ zoom, onZoom }: { zoom: number; onZoom(value?: number): void }) {
  const { ref, open, setOpen } = usePopover();
  return (
    <div ref={ref} className="relative shrink-0">
      <button data-popover-trigger aria-expanded={open} title="Zoom and fit width" onClick={() => setOpen(!open)}
        className="flex h-9 items-center gap-1 rounded-lg px-1 sm:px-2 text-xs font-medium text-slate-600 tabular-nums hover:bg-slate-100">
        {Math.round(zoom * 100)}% <Icon name="chevronDown" className="max-sm:hidden" />
      </button>
      {open && <div className="absolute top-full right-0 mt-2 w-44 rounded-xl border border-slate-200 bg-white p-2 shadow-lift max-sm:fixed max-sm:top-12 max-sm:right-3">
        <div className="flex items-center justify-between gap-1 rounded-lg bg-slate-100 text-sm tabular-nums">
          <button className="icon-btn" aria-label="Zoom out" disabled={zoom <= MIN_ZOOM} onClick={() => onZoom(zoom - 0.1)}><Icon name="minus" /></button>
          {Math.round(zoom * 100)}%
          <button className="icon-btn" aria-label="Zoom in" disabled={zoom >= MAX_ZOOM} onClick={() => onZoom(zoom + 0.1)}><Icon name="plus" /></button>
        </div>
        {[undefined, 1, 1.5, 2].map(value => (
          <button key={value ?? "fit"} className="block w-full rounded-lg px-3 py-2 text-left text-sm hover:bg-slate-100"
            onClick={() => { onZoom(value); setOpen(false); }}>{value ? `${value * 100}%` : "Fit width"}</button>
        ))}
      </div>}
    </div>
  );
}

export function NotebookNavigation({ nav, zoom, onZoom, panelOpen, onTogglePanel, follow, quiet }: {
  nav: PageNavigation; zoom: number; onZoom(value?: number): void;
  panelOpen: boolean; onTogglePanel(): void; follow: ReactNode;
  /** Out of sight until the pointer rests on the top edge (quietControls). */
  quiet?: boolean;
}) {
  const { title } = nav;
  return (
    <header aria-label="Notebook" className={`${quiet ? "edge-top" : ""} fixed inset-x-0 top-0 z-40 flex items-center gap-0.5 sm:gap-2 border-b border-[var(--card-border)] bg-white px-1 text-slate-900 sm:px-3`} style={{ height: DESKTOP_BAR_H }}>
      <Link to="/" aria-label="Library" title={`${title} · Back to Library`} className="icon-btn shrink-0 text-lg"><Icon name="back" /></Link>
      <div className="min-w-0 flex-1 max-sm:hidden">
        <div title={title} className="truncate text-sm font-semibold">{title}</div>
        {nav.sections.length > 0 && <div className="truncate text-xs text-slate-500">{nav.label(nav.current)}</div>}
      </div>
      <PagePicker nav={nav} quiet={quiet} />
      <div className="notebook-actions flex min-w-max flex-1 items-center justify-end gap-0.5 sm:gap-2">
        <ZoomMenu zoom={zoom} onZoom={onZoom} />
        <SyncBadge />
        {follow}
        <button className="btn btn-ghost shrink-0 gap-1.5 px-2 aria-pressed:bg-brand-50 aria-pressed:text-brand-700" aria-pressed={panelOpen}
          aria-label="Toggle side panel" title="Show or hide chat and side panel" onClick={onTogglePanel}>
          <NotebookGlyph name="chat" className="text-lg" /><span className="max-lg:hidden">Chat</span>
        </button>
      </div>
    </header>
  );
}
