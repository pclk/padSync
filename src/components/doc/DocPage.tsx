import "@/lib/rich-styles";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import guide from "virtual:padsync-guide";
import { Icon } from "@/components/Icons";
import { DocFigures, resolveFigures } from "./DocFigures";
import { DocNav } from "./DocNav";
import { DocTerms } from "./DocTerms";

// The developer guide (/doc): docs/developer, rendered once at build time (guide.ts, through the
// guide plugin in vite.config.ts) into this screen's code. It reads no local data; only the contents
// sidebar, figure viewer and term tooltips add interaction.
const parts = guide.parts.map(resolveFigures);

export function DocPage() {
  const { chapters, words, terms } = guide;
  // A thin reading-progress line under the header (L-493).
  const [progress, setProgress] = useState(0);
  useEffect(() => {
    let frame = 0;
    const update = () => {
      frame = 0;
      const max = document.documentElement.scrollHeight - innerHeight;
      setProgress(max > 0 ? Math.min(1, scrollY / max) : 0);
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    addEventListener("scroll", onScroll, { passive: true });
    return () => { removeEventListener("scroll", onScroll); cancelAnimationFrame(frame); };
  }, []);
  // Each heading gets a # on hover that copies its address (L-495).
  useEffect(() => {
    const added: HTMLElement[] = [];
    for (const h of document.querySelectorAll<HTMLElement>(".md-doc :is(h1, h2, h3)[id]")) {
      const a = document.createElement("a");
      a.href = `#${h.id}`;
      a.className = "doc-anchor";
      a.textContent = "#";
      a.title = "Copy a link to this section";
      a.addEventListener("click", () => { void navigator.clipboard?.writeText(`${location.origin}${location.pathname}#${h.id}`).catch(() => {}); });
      h.append(a);
      added.push(a);
    }
    return () => added.forEach((a) => a.remove());
  }, []);
  useEffect(() => {
    const before = document.title;
    document.title = "Developer guide · padSync";
    return () => { document.title = before; };
  }, []);
  return (
    <div className="min-h-dvh">
      <header className="sticky top-0 z-20 flex items-center gap-3 border-b border-slate-200 bg-[var(--chrome-bg)] px-4 py-2.5 pt-[max(0.625rem,env(safe-area-inset-top))]">
        <Link to="/" className="btn btn-ghost btn-sm -ml-2" aria-label="Back to the library">
          <Icon name="back" />
          <span className="hidden sm:inline">Library</span>
        </Link>
        <h1 className="truncate text-base font-semibold text-slate-900">padSync developer guide</h1>
        <span className="ml-auto hidden text-xs text-slate-500 sm:inline">
          {chapters.length} chapters · {Math.round(words / 230)} min read
        </span>
        <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-0.5 origin-left bg-brand-600" style={{ transform: `scaleX(${progress})` }} />
      </header>
      <div className="mx-auto flex max-w-[1240px] gap-10 px-4 sm:px-6">
        <DocNav chapters={chapters} />
        <main className="min-w-0 flex-1 pb-[40vh] pt-6 lg:pt-10">
          {parts.map((html, i) => (
            <section
              key={chapters[i]?.id ?? i}
              className="md-doc mx-auto max-w-[780px] border-b border-slate-200 pb-12 pt-2 last:border-b-0"
              dangerouslySetInnerHTML={{ __html: html }}
            />
          ))}
        </main>
      </div>
      <DocFigures />
      <DocTerms terms={terms} />
    </div>
  );
}
