"use client";
import { useLiveQuery } from "dexie-react-hooks";
import { useState } from "react";
import { db } from "@/lib/db";
import { keepStagedSection, placeStagedAnnotations, stagedSections } from "@/lib/pdf-migration";
import type { SectionEntity } from "@/lib/types";

// Ink from pages of a replaced PDF that didn't match a revised page with confidence (FT-034):
// listed at the top of the notebook until placed on a page (the likeliest offered first) or kept as
// a page of its own. Nothing is attached to a rewritten slide without being asked.

export function PlacementTray({ notebookId, sections }: { notebookId: string; sections: SectionEntity[] }) {
  const staged = useLiveQuery(() => stagedSections(notebookId), [notebookId]);
  const counts = useLiveQuery(async () => {
    const m = new Map<string, number>();
    for (const s of staged ?? []) {
      m.set(s.id, await db.entities.where("[parentId+kind+deleted]").anyOf(["stroke", "textbox", "image"].map((k) => [s.id, k, 0])).count());
    }
    return m;
  }, [staged]);
  const [target, setTarget] = useState<Record<string, string>>({});
  if (!staged?.length) return null;
  // The revised PDF's pages, by page number, to place onto.
  const pages = sections.filter((s) => s.data.pdf);
  const pageOf = (n: number) => pages.find((s) => s.data.pdf!.page === n);
  return (
    <section aria-label="Ink to place" data-placement-tray className="mx-auto mb-3 max-w-3xl rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950">
      <p className="font-medium">Ink from pages that changed in the revised PDF</p>
      <ul className="mt-2 space-y-2">
        {staged.map((s) => {
          const m = s.data.migrationPending!;
          const chosen = target[s.id] ?? pageOf(m.candidates[0] ?? -1)?.id ?? pages[0]?.id ?? "";
          return (
            <li key={s.id} className="flex flex-wrap items-center gap-2" data-staged={m.fromPage}>
              <span className="min-w-0 flex-1">Old page {m.fromPage}: {counts?.get(s.id) ?? "…"} marks{m.candidates.length ? ` (likely page ${m.candidates.join(" or ")})` : ""}</span>
              <select className="field w-auto py-1" aria-label={`Page to place old page ${m.fromPage}'s ink on`} value={chosen} onChange={(e) => setTarget({ ...target, [s.id]: e.target.value })}>
                {pages.map((p) => <option key={p.id} value={p.id}>Page {p.data.pdf!.page}{m.candidates.includes(p.data.pdf!.page) ? " (likely)" : ""}</option>)}
              </select>
              <button type="button" className="btn btn-primary btn-sm" disabled={!chosen} onClick={() => void placeStagedAnnotations(s.id, chosen)}>Place</button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void keepStagedSection(s.id)} title="Keep it as a page of its own, with the old slide under its ink">Keep as its own page</button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
