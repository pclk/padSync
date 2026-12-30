import { useEffect, useMemo, useRef, useState } from "react";
import type { UndoStack } from "@/ink/undo";
import { strokeBox } from "@/ink/geometry";
import { paintStroke, strokePath } from "@/ink/render";
import { db } from "@/lib/db";
import { listSectionHistory, previewSnapshotAt, restorableAt, restoreVersions, unrestore, type SectionHistory, type Version } from "@/lib/history";
import { pageInkOf } from "@/lib/page-ink";
import type { PageOpening } from "@/lib/page-opening";
import { showLine } from "./page-lines";
import { PAGE_WIDTH, type SectionEntity, type StrokeEntity } from "@/lib/types";
import { Dialog } from "./Dialog";

// Page history (FT-014): the page as it was at any moment it changed, drawn read-only, with what
// has since been erased, deleted or changed listed beside it. Chosen items come back as they were
// then, under their own ids, and nothing else on the page is touched; Undo takes a restore back.

const PREVIEW_W = 340;
const when = (ms: number) => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });

function Preview({ history, at, opening, selected }: { history: SectionHistory; at: number; opening: PageOpening | null; selected: ReadonlySet<string> }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const snap = useMemo(() => previewSnapshotAt(history, at, opening), [history, at, opening]);
  const height = useMemo(() => {
    const ink = snap.strokes.map((s) => strokeBox(s as unknown as StrokeEntity).maxY);
    const notes = snap.textboxes.map((t) => t.data.y + 24 * (t.data.text.split("\n").length + 1));
    return Math.max(snap.section?.data.minHeight ?? 800, ...ink, ...notes) + 20;
  }, [snap]);
  const scale = PREVIEW_W / PAGE_WIDTH;
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = PREVIEW_W * dpr;
    c.height = height * scale * dpr;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr * scale, 0, 0, dpr * scale, 0, 0);
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, PAGE_WIDTH, height);
    for (const s of snap.strokes) paintStroke(ctx, s.data, strokePath(s.data));
    ctx.textBaseline = "top";
    for (const t of snap.textboxes) {
      ctx.fillStyle = t.data.color || "#111";
      ctx.font = `${t.data.fontSize || 18}px system-ui, sans-serif`;
      t.data.text.split("\n").forEach((line, i) => ctx.fillText(line, t.data.x, t.data.y + i * (t.data.fontSize || 18) * 1.35, t.data.w));
    }
    // What's chosen to come back, outlined.
    ctx.strokeStyle = "#d97706";
    ctx.lineWidth = 3 / scale;
    for (const s of snap.strokes) if (selected.has(s.id)) { const b = strokeBox(s as unknown as StrokeEntity); ctx.strokeRect(b.minX - 6, b.minY - 6, b.maxX - b.minX + 12, b.maxY - b.minY + 12); }
    for (const t of snap.textboxes) if (selected.has(t.id)) ctx.strokeRect(t.data.x - 6, t.data.y - 6, t.data.w + 12, (t.data.fontSize || 18) * 1.35 * t.data.text.split("\n").length + 12);
  }, [snap, selected, height, scale]);
  return <canvas ref={canvas} data-history-preview aria-label={`The page at ${when(at)}`} role="img" className="w-full rounded-lg border border-slate-200" style={{ width: PREVIEW_W, height: height * scale }} />;
}

export function PageHistory({ notebookId, section, undo, onClose }: { notebookId: string; section: SectionEntity; undo?: UndoStack; onClose: () => void }) {
  const [history, setHistory] = useState<SectionHistory | null>(null);
  const [deletedPages, setDeletedPages] = useState<SectionEntity[]>([]);
  const [index, setIndex] = useState(0);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [status, setStatus] = useState("");
  /** How the page opens its drop-downs, for what was written on what they hold. */
  const [opening, setOpening] = useState<PageOpening | null>(null);
  const [reload, setReload] = useState(0);

  function chooseMoment(i: number) {
    setIndex(i);
    // The same row id can offer a different version after a restore.
    setChosen(new Set());
  }

  useEffect(() => {
    let live = true;
    void listSectionHistory(notebookId, section.id).then((h) => {
      if (!live) return;
      const page = document.querySelector(`[data-section-id="${CSS.escape(section.id)}"]`);
      setOpening((page && pageInkOf(page)?.opening) ?? null);
      setHistory(h);
      // Start one step back from now: the latest moment is the page as it is.
      chooseMoment(Math.max(0, h.moments.length - 2));
    });
    void db.entities.where("[notebookId+kind]").equals([notebookId, "section"]).filter((s) => s.deleted === 1).toArray().then((rows) => live && setDeletedPages(rows as SectionEntity[]));
    return () => { live = false; };
  }, [notebookId, section.id, reload]);

  const at = history?.moments[index] ?? 0;
  const items = useMemo(() => (history ? restorableAt(history, at, opening) : []), [history, at, opening]);

  const restore = async (versions: Version[], what: string) => {
    const { restored, before } = await restoreVersions(versions);
    const ids = restored.map((r) => r.id);
    undo?.push({ label: "restore", undo: () => unrestore(before, ids), redo: async () => { await restoreVersions(versions); } });
    // Behind a closed line, it wouldn't be seen to come back.
    for (const parent of new Set(restored.map((r) => r.parentId))) showLine(section.id, parent);
    setChosen(new Set());
    setStatus(`Restored ${what}. Undo takes it back.`);
    setReload((n) => n + 1);
  };

  const toggle = (id: string) => setChosen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const picked = items.filter((i) => chosen.has(i.id));

  return (
    <Dialog title="Page history" onClose={onClose} onSubmit={() => void restore(picked.map((i) => i.version), `${picked.length} ${picked.length === 1 ? "item" : "items"}`)} size="max-w-3xl">
      {!history ? <p className="mt-2 text-sm text-slate-500">Reading the page’s history…</p> : history.moments.length < 2 ? (
        <p className="mt-2 text-sm text-slate-600">Nothing on this page has changed yet.</p>
      ) : (
        <>
          <label className="mt-2 block text-sm text-slate-700">
            <span className="flex justify-between"><span>As it was at</span><span className="tabular-nums" data-history-moment>{when(at)}</span></span>
            <input type="range" min={0} max={history.moments.length - 1} value={index} onChange={(e) => chooseMoment(Number(e.target.value))} className="w-full" aria-valuetext={when(at)} aria-label="Moment" />
          </label>
          <div className="mt-3 grid gap-3 sm:grid-cols-[auto_1fr]">
            <Preview history={history} at={at} opening={opening} selected={chosen} />
            <div>
              <p role="status" className="text-sm text-slate-600">
                {items.length ? `${items.length} ${items.length === 1 ? "thing was" : "things were"} different then` : "The page was the same then as now."}
              </p>
              <ul className="mt-2 max-h-72 space-y-1 overflow-y-auto" aria-label="What can come back">
                {items.map((i) => (
                  <li key={i.id}>
                    <label className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-slate-50" data-history-item={i.kind}>
                      <input type="checkbox" checked={chosen.has(i.id)} onChange={() => toggle(i.id)} />
                      <span className="flex-1">{i.label}{i.line && <span className="block text-xs text-slate-500">on “{i.line}”</span>}</span>
                      <span className="text-xs text-slate-500">{i.change === "deleted" ? (i.kind === "stroke" ? "erased since" : "deleted since") : "changed since"}</span>
                    </label>
                  </li>
                ))}
              </ul>
              {items.length > 1 && (
                <button type="button" className="btn btn-ghost btn-sm mt-1" onClick={() => setChosen(chosen.size === items.length ? new Set() : new Set(items.map((i) => i.id)))}>
                  {chosen.size === items.length ? "Choose none" : "Choose all"}
                </button>
              )}
            </div>
          </div>
        </>
      )}
      {deletedPages.length > 0 && (
        <div className="mt-4 border-t border-slate-100 pt-3">
          <p className="text-sm font-medium text-slate-800">Deleted pages in this notebook</p>
          <ul className="mt-1 space-y-1">
            {deletedPages.map((p) => (
              <li key={p.id} className="flex items-center gap-2 text-sm">
                <span className="flex-1">{p.data.title || "Untitled page"}</span>
                <button type="button" className="btn btn-secondary btn-sm" data-restore-page={p.id}
                  onClick={() => void restore([{ id: p.id, kind: "section", notebookId: p.notebookId, parentId: p.parentId, data: p.data, hlc: p.hlc, deleted: 0 }], `“${p.data.title || "Untitled page"}”`)}>
                  Restore page
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {status && <p role="status" className="mt-3 text-sm text-emerald-700">{status}</p>}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn btn-secondary" onClick={onClose} data-autofocus>Close</button>
        <button type="submit" className="btn btn-primary" disabled={!picked.length}>Restore selected</button>
      </div>
    </Dialog>
  );
}
