import { useState, type ReactNode } from "react";
import { Link } from "react-router";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "@/lib/db";
import { updateData } from "@/lib/store";
import { formatEdited } from "@/lib/library";
import { bookProgress, placeOf, type BookState } from "@/lib/reading";
import type { NotebookData, NotebookEntity, ReadingData, SectionData } from "@/lib/types";
import type { Classic } from "@/lib/classics";
import { Classics } from "./Classics";
import { Icon } from "./Icons";
import { NotebookThumb } from "./NotebookThumb";
import { ItemMenu, type MenuEntry } from "./Library";

// The Books shelf in the library (Library.tsx): books (EPUBs, and PDFs imported to read) kept apart
// from notebooks, courses and cards. Covers, how far you've read, what to pick up next, and the
// book-only actions (finished, read again, the reading companion). See docs/developer/04-web-app.md.

type Filter = "all" | BookState;
type Sort = "recent" | "title" | "author" | "progress";
type Action = "open" | "open-tab" | "rename" | "finished" | "again" | "companion" | "unshelve" | "export-pdf" | "delete";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const setReading = (id: string, patch: (r: ReadingData) => ReadingData) =>
  updateData<NotebookData>(id, (d) => (d.reading ? { ...d, reading: patch(d.reading) } : d));

/** What the shelf needs from a book's pages: where the reader is, and a picture for a cover. */
interface Pages { place: string; pdf?: SectionData["pdf"]; picture?: string }

export function Bookshelf({ books, counts, edited, opened, now, onOpen, onImport, onAddClassic, onRename, onDelete, onExport }: {
  books: NotebookEntity[];
  /** Sections per notebook. */
  counts: Map<string, number> | undefined;
  edited: Map<string, number> | undefined;
  opened: ReadonlyMap<string, number>;
  now: number;
  onOpen: (book: NotebookEntity, newTab?: boolean) => void;
  onImport: () => void;
  onAddClassic: (book: Classic) => void;
  onRename: (book: NotebookEntity) => void;
  onDelete: (ids: string[]) => void;
  onExport: (ids: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<Sort>("recent");
  const [menu, setMenu] = useState<{ x: number; y: number; book: NotebookEntity; from?: HTMLElement } | null>(null);

  const key = books.map((b) => `${b.id}:${b.data.reading?.reached ?? 0}`).join(",");
  const pages = useLiveQuery(async () => {
    const out = new Map<string, Pages>();
    await Promise.all(books.map(async (b) => {
      const secs = ((await db.entities.where("[notebookId+kind]").equals([b.id, "section"]).toArray()).filter((s) => !s.deleted) as { data: SectionData }[])
        .sort((x, y) => x.data.order - y.data.order);
      const reached = Math.min(secs.length - 1, Math.max(0, b.data.reading?.reached ?? 0));
      const first = secs[0]?.data;
      const picture = first?.blocks?.find((bl) => bl.type === "image");
      out.set(b.id, { place: placeOf(secs[reached]?.data, reached), pdf: first?.pdf, ...(picture?.type === "image" ? { picture: picture.src } : {}) });
    }));
    return out;
  }, [key]);

  const lastRead = (b: NotebookEntity) => Math.max(opened.get(b.id) ?? 0, edited?.get(b.id) ?? b.data.createdAt);
  const progress = (b: NotebookEntity) => bookProgress(b.data.reading!, counts?.get(b.id) ?? 0, opened.has(b.id));
  const author = (b: NotebookEntity) => b.data.reading?.author ?? "";

  const term = query.trim().toLocaleLowerCase();
  const shown = books
    .filter((b) => !term || b.data.title.toLocaleLowerCase().includes(term) || author(b).toLocaleLowerCase().includes(term))
    .filter((b) => filter === "all" || progress(b).state === filter)
    .sort((a, b) => (
      sort === "title" ? a.data.title.localeCompare(b.data.title)
      : sort === "author" ? (author(a) || "￿").localeCompare(author(b) || "￿") || a.data.title.localeCompare(b.data.title)
      : sort === "progress" ? progress(b).fraction - progress(a).fraction
      : lastRead(b) - lastRead(a)) || a.id.localeCompare(b.id));
  const tally = (s: BookState) => books.filter((b) => progress(b).state === s).length;
  // The book to pick up again: the one read last that isn't finished.
  const current = !term && filter === "all" ? [...books].filter((b) => progress(b).state === "reading").sort((a, b) => lastRead(b) - lastRead(a))[0] : undefined;

  const entries = (b: NotebookEntity): MenuEntry<Action>[] => {
    const r = b.data.reading!;
    const done = progress(b).state === "finished";
    return [
      { id: "open", icon: "book", label: "Open" },
      { id: "open-tab", icon: "globe", label: "Open in new tab" },
      { id: "rename", icon: "edit", label: "Rename" },
      done ? { id: "again", icon: "repeat", label: "Read again" } : { id: "finished", icon: "tick", label: "Mark as finished" },
      { id: "companion", icon: "sparkles", label: r.companion ? "Turn off the reading companion" : "Turn on the reading companion" },
      { id: "export-pdf", icon: "fileDown", label: "Export as PDF" },
      { id: "unshelve", icon: "notebook", label: "Move to notebooks" },
      { id: "delete", icon: "trash", label: "Delete", danger: true },
    ];
  };
  const run = (action: Action, b: NotebookEntity) => {
    switch (action) {
      case "open": return onOpen(b);
      case "open-tab": return onOpen(b, true);
      case "rename": return onRename(b);
      case "finished": return void setReading(b.id, (r) => ({ ...r, finishedAt: Date.now(), reached: Math.max(r.reached ?? 0, (counts?.get(b.id) ?? 1) - 1) }));
      // From the start, spoiler line too: a reread is a new read.
      case "again": return void setReading(b.id, (r) => ({ ...r, finishedAt: undefined, reached: 0 }));
      case "companion": return void setReading(b.id, (r) => ({ ...r, companion: !r.companion }));
      case "unshelve": return void setReading(b.id, (r) => ({ ...r, shelf: false }));
      case "export-pdf": return onExport([b.id]);
      case "delete": return onDelete([b.id]);
    }
  };

  const status = (b: NotebookEntity) => {
    const { fraction, state } = progress(b);
    const n = counts?.get(b.id);
    if (state === "finished") return "Finished";
    if (state === "unread") return n === undefined ? "Not started" : `Not started · ${plural(n, "page")}`;
    return `${Math.round(fraction * 100)}% · ${pages?.get(b.id)?.place ?? "…"}`;
  };
  const bar = (b: NotebookEntity, className = "") => {
    const { fraction, state } = progress(b);
    return (
      <div role="progressbar" aria-label={`How far you've read ${b.data.title}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)}
        className={`h-1 overflow-hidden rounded-full bg-slate-100 ${className}`}>
        <div className={`h-full rounded-full ${state === "finished" ? "bg-emerald-500" : "bg-brand-600"}`} style={{ width: `${Math.max(fraction * 100, state === "reading" ? 2 : 0)}%` }} />
      </div>
    );
  };
  const opener = (b: NotebookEntity, className: string, children: ReactNode) => (
    <Link to={`/notebook?id=${b.id}`} className={className} onClick={(e) => { if (e.metaKey || e.ctrlKey || e.shiftKey) return; e.preventDefault(); onOpen(b); }}>{children}</Link>
  );
  const more = (b: NotebookEntity) => (
    <button type="button" aria-label={`More actions for ${b.data.title}`} aria-haspopup="menu" title="More actions" className="icon-btn h-8 w-8 shrink-0 pointer-coarse:h-11 pointer-coarse:w-11"
      aria-expanded={!!menu?.from && menu.book.id === b.id}
      onClick={(e) => {
        if (menu?.from === e.currentTarget) return setMenu(null);
        const r = e.currentTarget.getBoundingClientRect();
        setMenu({ x: r.right - 208, y: r.bottom + 4, book: b, from: e.currentTarget });
      }}>
      <Icon name="more" />
    </button>
  );

  return (
    <div data-no-marquee>
      <header className="mb-6 flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
        <div className="min-w-0">
          <h1 className="workspace-title text-slate-900">Books</h1>
          {!!books.length && (
            <p className="mt-1 text-sm text-slate-500">
              {[plural(books.length, "book"), tally("reading") && `${tally("reading")} reading`, tally("finished") && `${tally("finished")} finished`].filter(Boolean).join(" · ")}
            </p>
          )}
        </div>
        {!!books.length && <button type="button" onClick={onImport} className="btn btn-primary"><Icon name="import" />Import book</button>}
      </header>

      {!books.length ? (
        <div className="mt-8 rounded-2xl border border-slate-200 bg-white px-6 py-14 text-center shadow-card">
          <span className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-50 text-2xl text-brand-700"><Icon name="book" /></span>
          <p className="mb-2 text-lg font-semibold text-slate-900">No books yet</p>
          <p className="mx-auto max-w-md text-sm text-slate-500">
            Import a DRM-free EPUB, or a PDF to read as a book. Each one gets a notes margin for the Pencil and a reading companion
            that never looks past where you&apos;ve read. Drop files anywhere here.
          </p>
          <button type="button" onClick={onImport} className="btn btn-primary mt-6"><Icon name="import" />Import book</button>
        </div>
      ) : (
        <>
          {current && (
            <section aria-labelledby="reading-now" className="study-strip mb-5 flex flex-wrap items-center gap-5 p-5 sm:flex-nowrap">
              {opener(current, "relative block h-36 w-24 shrink-0 overflow-hidden rounded-md shadow-card", <BookCover book={current} pages={pages?.get(current.id)} edited={edited} />)}
              <div className="min-w-0 flex-1 basis-56">
                <h2 id="reading-now" className="section-label">Continue reading</h2>
                <p className="mt-1 truncate text-lg font-semibold text-slate-900" title={current.data.title}>{current.data.title}</p>
                {author(current) && <p className="truncate text-sm text-slate-500">{author(current)}</p>}
                <p className="mt-2 truncate text-sm text-slate-600">{status(current)}</p>
                {bar(current, "mt-2 max-w-md")}
              </div>
              {opener(current, "btn btn-primary shrink-0", <><Icon name="book" />Continue</>)}
            </section>
          )}

          <div className="library-tools sticky top-0 z-20 -mx-4 mb-5 flex flex-wrap items-center gap-2 border-b border-slate-200/80 px-4 py-3 sm:-mx-8 sm:px-8">
            <label className="relative min-w-0 flex-1 basis-48 sm:max-w-sm">
              <span className="sr-only">Search books</span>
              <Icon name="search" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search titles and authors…" className="field pl-9" />
            </label>
            <span className="ml-auto flex flex-wrap items-center gap-2">
              <div role="group" aria-label="Show" className="segmented">
                {([["all", "All"], ["reading", "Reading"], ["unread", "Not started"], ["finished", "Finished"]] as const).map(([id, label]) => (
                  <button key={id} type="button" aria-pressed={filter === id} onClick={() => setFilter(id)}>{label}</button>
                ))}
              </div>
              <label>
                <span className="sr-only">Sort by</span>
                <select value={sort} onChange={(e) => setSort(e.target.value as Sort)} className="field w-auto pr-8">
                  <option value="recent">Recently read</option><option value="title">Title A–Z</option><option value="author">Author A–Z</option><option value="progress">Furthest read</option>
                </select>
              </label>
            </span>
          </div>

          {!shown.length ? (
            <div className="card mt-8 p-10 text-center">
              <h3 className="font-medium text-slate-900">No books here</h3>
              <p className="mt-2 text-sm text-slate-500">{term ? "Try another title or author." : "Nothing on the shelf matches this filter."}</p>
              <button type="button" onClick={() => { setQuery(""); setFilter("all"); }} className="btn btn-secondary mt-4">Show all books</button>
            </div>
          ) : (
            <ul aria-label="Books" className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
              {shown.map((b) => (
                <li key={b.id} className="card group flex min-w-0 flex-col p-3" onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, book: b }); }}>
                  {opener(b, "relative block aspect-[2/3] overflow-hidden rounded-lg shadow-card transition-shadow hover:shadow-lift",
                    <BookCover book={b} pages={pages?.get(b.id)} edited={edited} />)}
                  {bar(b, "mt-2")}
                  <div className="mt-1.5 flex items-start gap-1">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-slate-900" title={b.data.title}>{b.data.title}</p>
                      {author(b) && <p className="truncate text-xs text-slate-500">{author(b)}</p>}
                      <p className="truncate text-xs text-slate-500" title={formatEdited(lastRead(b), now).replace(/^Edited/, "Read")}>{status(b)}</p>
                    </div>
                    <div className="-mr-1.5">{more(b)}</div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {!term && filter === "all" && <Classics books={books} onAdd={onAddClassic} />}

      {menu && <ItemMenu x={menu.x} y={menu.y} from={menu.from} entries={entries(menu.book)} onPick={(a) => run(a, menu.book)} onClose={() => setMenu(null)} />}
    </div>
  );
}

const COVERS = ["#7c2d12", "#1e3a8a", "#14532d", "#581c87", "#713f12", "#134e4a", "#831843", "#334155"];

/** The book's cover: the EPUB's own, else its first picture, else its first PDF page, else one made from the title. */
function BookCover({ book, pages, edited }: { book: NotebookEntity; pages: Pages | undefined; edited: Map<string, number> | undefined }) {
  const src = book.data.reading?.cover ?? pages?.picture;
  if (src) return <img src={src} alt="" className="absolute inset-0 h-full w-full object-cover" />;
  if (pages?.pdf) return <div className="absolute inset-0 bg-[#fdfdfb]"><NotebookThumb cover notebookId={book.id} stamp={edited === undefined ? undefined : edited.get(book.id) ?? book.data.createdAt} /></div>;
  let h = 0;
  for (const c of book.id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return (
    <div aria-hidden className="absolute inset-0 flex flex-col justify-between p-3 text-white" style={{ background: COVERS[h % COVERS.length] }}>
      <span className="absolute inset-y-0 left-2 w-px bg-white/20" />
      <span className="line-clamp-5 font-serif text-base font-semibold leading-snug">{book.data.title}</span>
      {book.data.reading?.author && <span className="line-clamp-2 text-xs uppercase tracking-wide text-white/75">{book.data.reading.author}</span>}
    </div>
  );
}
