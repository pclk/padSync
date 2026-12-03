"use client";
import { updateData } from "@/lib/store";
import { placeOf } from "@/lib/reading";
import type { NotebookData, ReadingData, SectionEntity } from "@/lib/types";
import { Icon } from "./Icons";

/**
 * Above the chat for a book: the reading companion switch, and the spoiler line (how far you've
 * read; the AI sees nothing past it). A PDF notebook that isn't a book yet can become one here.
 */
export function ReadingBar({ notebookId, reading, sections, index }: { notebookId: string; reading: ReadingData | null | undefined; sections: SectionEntity[]; index: number }) {
  const set = (patch: (r: ReadingData) => ReadingData) =>
    void updateData<NotebookData>(notebookId, (d) => ({ ...d, reading: patch(d.reading ?? { format: "pdf", companion: false }) }));
  if (!reading) {
    if (!sections.some((s) => s.data.pdf)) return null;
    return (
      <div className="flex shrink-0 items-center gap-2 border-b border-slate-200 px-4 py-2 text-xs text-slate-500">
        <Icon name="book" className="shrink-0" />
        <span className="min-w-0 flex-1">Reading this PDF as a book?</span>
        <button className="btn btn-ghost btn-sm" onClick={() => set(() => ({ format: "pdf", companion: true, reached: Math.max(0, index) }))}>
          Use reading companion
        </button>
      </div>
    );
  }
  const reached = Math.min(sections.length - 1, reading.reached ?? 0);
  return (
    <div className="shrink-0 space-y-1.5 border-b border-slate-200 px-4 py-2.5 text-xs text-slate-600">
      <label className="flex items-center gap-2">
        <Icon name="book" className="shrink-0 text-brand-600" />
        <span className="min-w-0 flex-1 font-medium text-slate-800">Reading companion</span>
        <input type="checkbox" role="switch" aria-label="Reading companion" checked={reading.companion} onChange={(e) => {
          // Read now: the controlled box is back to its old state by the time the update runs.
          const companion = e.target.checked;
          set((r) => ({ ...r, companion }));
        }} />
      </label>
      {reading.companion && (
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate" title="The AI sees nothing past this point and is asked not to spoil it">
            No spoilers past <span className="font-medium text-slate-800">{placeOf(sections[reached]?.data, reached)}</span>
          </span>
          {index >= 0 && index !== reached && (
            <button className="btn btn-ghost btn-sm" title="Move the spoiler line to the page on screen" onClick={() => set((r) => ({ ...r, reached: index }))}>
              Set to this page
            </button>
          )}
        </div>
      )}
    </div>
  );
}
