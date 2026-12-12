import { useEffect, useState } from "react";
import { Icon } from "@/components/Icons";
import type { GuideChapter as DocChapter } from "./guide";

/** The guide's contents: every chapter, and the sections of the one being read. A sticky sidebar
 *  on wide screens; a Contents button that opens it over the page on narrow ones. */
export function DocNav({ chapters }: { chapters: DocChapter[] }) {
  const [active, setActive] = useState<{ chapter: string; section: string | null }>({ chapter: chapters[0]?.id ?? "", section: null });
  const [open, setOpen] = useState(false);
  // An instant filter over chapter and section titles (M-194), and chapters you've unfolded by hand
  // (M-195); the one being read always unfolds.
  const [query, setQuery] = useState("");
  const [unfolded, setUnfolded] = useState<Set<string>>(() => new Set());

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

  const q = query.trim().toLowerCase();
  const matches = (t: string) => !q || t.toLowerCase().includes(q);
  const list = (
    <ol className="space-y-0.5 text-sm">
      {chapters.map((c, i) => {
        const current = c.id === active.chapter;
        const sections = c.sections.filter((s) => matches(s.title) || matches(c.title));
        if (q && !matches(c.title) && !sections.length) return null;
        const shown = !!q || current || unfolded.has(c.id);
        return (
          <li key={c.id} className="relative">
            {c.sections.length > 0 && (
              <button type="button" aria-label={`${shown ? "Fold" : "Unfold"} ${c.title}`} aria-expanded={shown}
                onClick={() => setUnfolded((u) => { const n = new Set(u); if (n.has(c.id)) n.delete(c.id); else n.add(c.id); return n; })}
                className="absolute -left-4 top-1.5 flex h-5 w-4 items-center justify-center text-slate-400 hover:text-slate-700">
                <Icon name={shown ? "chevronDown" : "chevronRight"} />
              </button>
            )}
            <a
              href={`#${c.id}`}
              onClick={() => setOpen(false)}
              aria-current={current && !active.section ? "location" : undefined}
              className={`flex gap-2 rounded-md px-2 py-1.5 transition-colors hover:bg-slate-100 hover:text-slate-900 ${current ? "font-semibold text-slate-900" : "text-slate-600"}`}
            >
              <span className="w-5 shrink-0 text-right tabular-nums text-slate-400">{i}</span>
              <span>{c.title}</span>
            </a>
            {shown && sections.length > 0 && (
              <ol className="mb-2 ml-[1.15rem] mt-0.5 border-l border-slate-200">
                {sections.map((s) => (
                  <li key={s.id}>
                    <a
                      href={`#${s.id}`}
                      onClick={() => setOpen(false)}
                      aria-current={active.section === s.id ? "location" : undefined}
                      className="-ml-px block border-l-2 border-transparent py-1 pl-4 pr-2 text-sm text-slate-500 transition-colors hover:text-slate-900 aria-[current=location]:border-brand-600 aria-[current=location]:font-medium aria-[current=location]:text-brand-700"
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
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search the guide" aria-label="Search the guide" className="field mb-3 ml-2 w-[calc(100%-0.5rem)]" />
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
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search the guide" aria-label="Search the guide" className="field mb-3" />
            {list}
          </nav>
        </div>
      )}
    </>
  );
}
