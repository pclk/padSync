"use client";

import { useEffect, useState } from "react";
import { Icon } from "@/components/Icons";
import type { GuideChapter as DocChapter } from "./guide";

/** The guide's contents: every chapter, and the sections of the one being read. A sticky sidebar
 *  on wide screens; a Contents button that opens it over the page on narrow ones. */
export function DocNav({ chapters }: { chapters: DocChapter[] }) {
  const [active, setActive] = useState<{ chapter: string; section: string | null }>({ chapter: chapters[0]?.id ?? "", section: null });
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const ids = chapters.flatMap((c) => [c.id, ...c.sections.map((s) => s.id)]);
    const owner = new Map(chapters.flatMap((c) => [[c.id, c.id] as const, ...c.sections.map((s) => [s.id, c.id] as const)]));
    let frame = 0;
    const update = () => {
      frame = 0;
      // The last heading above a line just under the sticky header is where the reader is.
      let at = ids[0];
      for (const id of ids) {
        const el = document.getElementById(id);
        if (el && el.getBoundingClientRect().top <= 96) at = id;
        else if (el) break;
      }
      const chapter = owner.get(at) ?? chapters[0]?.id ?? "";
      setActive({ chapter, section: at === chapter ? null : at });
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    addEventListener("scroll", onScroll, { passive: true });
    addEventListener("resize", onScroll);
    return () => { removeEventListener("scroll", onScroll); removeEventListener("resize", onScroll); cancelAnimationFrame(frame); };
  }, [chapters]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [open]);

  const list = (
    <ol className="space-y-0.5 text-[13.5px]">
      {chapters.map((c, i) => {
        const current = c.id === active.chapter;
        return (
          <li key={c.id}>
            <a
              href={`#${c.id}`}
              onClick={() => setOpen(false)}
              aria-current={current && !active.section ? "location" : undefined}
              className={`flex gap-2 rounded-md px-2 py-1.5 transition-colors hover:bg-slate-100 hover:text-slate-900 ${current ? "font-semibold text-slate-900" : "text-slate-600"}`}
            >
              <span className="w-5 shrink-0 text-right tabular-nums text-slate-400">{i}</span>
              <span>{c.title}</span>
            </a>
            {current && c.sections.length > 0 && (
              <ol className="mb-2 ml-[1.15rem] mt-0.5 border-l border-slate-200">
                {c.sections.map((s) => (
                  <li key={s.id}>
                    <a
                      href={`#${s.id}`}
                      onClick={() => setOpen(false)}
                      aria-current={active.section === s.id ? "location" : undefined}
                      className="-ml-px block border-l-2 border-transparent py-1 pl-4 pr-2 text-[13px] text-slate-500 transition-colors hover:text-slate-900 aria-[current=location]:border-brand-600 aria-[current=location]:font-medium aria-[current=location]:text-brand-700"
                    >
                      {s.title}
                    </a>
                  </li>
                ))}
              </ol>
            )}
          </li>
        );
      })}
    </ol>
  );

  return (
    <>
      <nav aria-label="Guide contents" className="sticky top-[57px] hidden max-h-[calc(100dvh-57px)] w-64 shrink-0 overflow-y-auto py-10 pr-2 lg:block">
        <p className="mb-2 px-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">Contents</p>
        {list}
      </nav>
      <div className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] right-4 z-30 lg:hidden">
        <button className="btn btn-secondary shadow-[var(--shadow-lift)]" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name={open ? "x" : "list"} />
          {open ? "Close" : "Contents"}
        </button>
      </div>
      {open && (
        <div className="fixed inset-0 z-20 bg-[var(--color-backdrop)] lg:hidden" onClick={() => setOpen(false)}>
          <nav
            aria-label="Guide contents"
            className="absolute inset-x-3 bottom-20 top-16 overflow-y-auto rounded-2xl border border-slate-200 bg-[var(--surface)] p-3 shadow-[var(--shadow-lift)]"
            onClick={(e) => e.stopPropagation()}
          >
            {list}
          </nav>
        </div>
      )}
    </>
  );
}
