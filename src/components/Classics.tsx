import { useEffect, useState } from "react";
import { classicCover, listClassics, classicsToAdd, type Classic } from "@/lib/classics";
import type { NotebookEntity } from "@/lib/types";

/** Classic novels to start with, on the Books shelf: one click puts the book on the shelf and opens it. */
export function Classics({ books, onAdd }: { books: NotebookEntity[]; onAdd: (book: Classic) => void }) {
  const [all, setAll] = useState<Classic[]>([]);
  useEffect(() => {
    const stop = new AbortController();
    listClassics(stop.signal).then(setAll, () => { /* offline: nothing to offer */ });
    return () => stop.abort();
  }, []);
  const offered = classicsToAdd(all, books);
  if (!offered.length) return null;
  return (
    <section aria-labelledby="classics" className="mt-10">
      <h2 id="classics" className="text-lg font-semibold text-slate-900">Classic novels</h2>
      <p className="mb-4 mt-0.5 text-sm text-slate-500">Free to read. Choose one to add it to your books.</p>
      <ul className="grid grid-cols-3 gap-x-4 gap-y-5 sm:grid-cols-4 lg:grid-cols-6 xl:grid-cols-8">
        {offered.map((c) => (
          <li key={c.id} className="min-w-0">
            <button type="button" onClick={() => onAdd(c)} title={`Add “${c.title}” to your books`} className="block w-full text-left">
              <img src={classicCover(c)} alt="" loading="lazy" className="aspect-[2/3] w-full rounded-lg object-cover shadow-card transition-shadow hover:shadow-lift" />
              <span className="mt-2 block truncate text-sm font-medium text-slate-900">{c.title}</span>
              <span className="block truncate text-xs text-slate-500">{c.author}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
