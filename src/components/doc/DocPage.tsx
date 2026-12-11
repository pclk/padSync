import "@/lib/rich-styles";
import { useEffect } from "react";
import { Link } from "react-router";
import guide from "virtual:padsync-guide";
import { Icon } from "@/components/Icons";
import { DocNav } from "./DocNav";
import { DocTerms } from "./DocTerms";

// The developer guide (/doc): docs/developer, rendered once at build time (guide.ts, through the
// guide plugin in vite.config.ts) into this screen's code. It reads no local data; only the contents
// sidebar (DocNav) and the term tooltips (DocTerms) do anything in the browser.

export function DocPage() {
  const { chapters, parts, words, terms } = guide;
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
        <h1 className="truncate text-[15px] font-semibold text-slate-900">padSync developer guide</h1>
        <span className="ml-auto hidden text-xs text-slate-500 sm:inline">
          {chapters.length} chapters · {Math.round(words / 230)} min read
        </span>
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
      <DocTerms terms={terms} />
    </div>
  );
}
