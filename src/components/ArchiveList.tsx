import { folderOf, folderPath, sortFolders } from "@/lib/library";
import type { FolderEntity } from "@/lib/types";
import { Icon } from "./Icons";
import { EmptyLine } from "./Quiet";

/** Archive in the library (Library.tsx): the folders put away, to look inside or bring back. */
export function ArchiveList({ folders, all, inside, busy, onOpen, onUnarchive }: {
  /** The archived folders that aren't inside another archived one. */
  folders: FolderEntity[];
  all: Map<string, FolderEntity>;
  inside: (id: string) => number;
  busy: boolean;
  onOpen: (id: string) => void;
  onUnarchive: (id: string) => void;
}) {
  return (
    <section aria-labelledby="archive-title">
      <h1 id="archive-title" className="workspace-title text-slate-900">Archive</h1>
      <p className="mb-5 mt-1 text-sm text-slate-500">Hidden from Library, search and Today. Their cards stay in review.</p>
      {!folders.length ? <EmptyLine title="Nothing archived" message="Archive a folder from its menu when you're done with it." /> : (
        <ul aria-label="Archived folders" className="card overflow-hidden">
          {sortFolders(folders).map((f) => {
            const n = inside(f.id);
            const at = folderPath(folderOf(f, all), all).map((p) => p.data.name).join(" › ");
            return (
              <li key={f.id} className="flex items-center gap-3 border-b border-slate-100 py-1.5 pl-3 pr-2 last:border-b-0 hover:bg-slate-50">
                <button type="button" onClick={() => onOpen(f.id)} className="flex min-w-0 flex-1 items-center gap-3 rounded-lg py-1.5 text-left">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-base text-brand-700"><Icon name={f.data.course?.code ? "school" : "folder"} /></span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-slate-900" title={f.data.name}>{f.data.name}</span>
                    <span className="block truncate text-xs text-slate-500">{[at && `In ${at}`, `${n} ${n === 1 ? "item" : "items"}`].filter(Boolean).join(" · ")}</span>
                  </span>
                </button>
                <button type="button" disabled={busy} onClick={() => onUnarchive(f.id)} className="btn btn-secondary btn-sm shrink-0">Unarchive</button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
