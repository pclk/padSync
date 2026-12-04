"use client";
import { useEffect, useRef, useState } from "react";
import { addLayer, deleteLayer, type LayerView } from "@/lib/layers";
import type { InkLayer } from "@/lib/types";
import { Icon } from "./Icons";

// The layer switcher (FT-037): which layer you write on, and how each other one is shown — as is,
// faint under your ink for comparison, or hidden to solve again fresh. Only the view changes here;
// no stroke is written (except deleting a layer, which erases its ink, recoverable in page history).

export function LayerControl({ notebookId, layers, view, onView, compact }: {
  notebookId: string;
  layers: InkLayer[];
  view: LayerView;
  onView: (v: LayerView) => void;
  /** The floating pill: an icon only. */
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", esc); };
  }, [open]);

  const active = layers.find((l) => l.id === view.activeLayerId) ?? layers[0];
  const without = (xs: string[], id: string) => xs.filter((x) => x !== id);
  const show = (id: string, how: "visible" | "overlay" | "hidden") => onView({
    ...view,
    hiddenLayerIds: how === "hidden" ? [...without(view.hiddenLayerIds, id), id] : without(view.hiddenLayerIds, id),
    overlayLayerIds: how === "overlay" ? [...without(view.overlayLayerIds, id), id] : without(view.overlayLayerIds, id),
  });
  const how = (id: string) => (view.hiddenLayerIds.includes(id) ? "hidden" : view.overlayLayerIds.includes(id) ? "overlay" : "visible");
  const add = async (kind: InkLayer["kind"]) => {
    const made = await addLayer(notebookId, kind);
    // A new attempt starts fresh: the earlier ones hidden. Corrections go over what's there.
    onView({
      ...view,
      activeLayerId: made.id,
      hiddenLayerIds: kind === "attempt" ? layers.map((l) => l.id) : without(view.hiddenLayerIds, made.id),
      overlayLayerIds: kind === "attempt" ? [] : view.overlayLayerIds,
    });
  };

  return (
    <div ref={box} className="relative">
      <button
        type="button"
        className={compact ? "icon-btn h-10 w-10 text-lg" : "btn btn-ghost w-full justify-start px-2.5"}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`Handwriting layer: ${active.name}`}
        title={`Writing on ${active.name}`}
        data-layer-control
        onClick={() => setOpen(!open)}
      >
        <Icon name="layers" className="text-lg" />
        {!compact && <span className="truncate">{active.name}</span>}
      </button>
      {open && (
        <div role="dialog" aria-label="Handwriting layers" className="absolute left-0 top-full z-50 mt-1 w-72 rounded-xl border border-slate-200 bg-white p-2 text-sm shadow-lift">
          <ul className="space-y-1">
            {layers.map((l) => {
              const isActive = l.id === active.id;
              const shown = how(l.id);
              return (
                <li key={l.id} data-layer={l.id} className={`flex items-center gap-1 rounded-lg px-1.5 py-1 ${isActive ? "bg-brand-50" : ""}`}>
                  <button type="button" className="flex-1 truncate text-left" aria-pressed={isActive} onClick={() => onView({ ...view, activeLayerId: l.id, hiddenLayerIds: without(view.hiddenLayerIds, l.id), overlayLayerIds: without(view.overlayLayerIds, l.id) })}>
                    {isActive ? "✎ " : ""}{l.name}
                  </button>
                  {!isActive && (
                    <>
                      <button type="button" className="icon-btn h-8 w-8" aria-pressed={shown !== "hidden"} aria-label={shown === "hidden" ? `Show ${l.name}` : `Hide ${l.name}`} title={shown === "hidden" ? "Show" : "Hide"} onClick={() => show(l.id, shown === "hidden" ? "visible" : "hidden")}>
                        <Icon name={shown === "hidden" ? "eyeOff" : "eye"} />
                      </button>
                      <button type="button" className="icon-btn h-8 w-8" aria-pressed={shown === "overlay"} aria-label={`Compare: ${l.name} faint under your ink`} title="Faint, to compare" onClick={() => show(l.id, shown === "overlay" ? "visible" : "overlay")}>
                        <span className="text-xs font-semibold opacity-50">◐</span>
                      </button>
                    </>
                  )}
                  {l.id !== "default" && (
                    <button type="button" className="icon-btn h-8 w-8 text-rose-600" aria-label={`Delete ${l.name}`} title="Delete this layer (its ink can be restored from page history)"
                      onClick={() => { if (confirm(`Delete “${l.name}” and its handwriting? Page history can bring the ink back.`)) void deleteLayer(notebookId, l.id).then(() => isActive && onView({ ...view, activeLayerId: "default" })); }}>
                      <Icon name="trash" />
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          <div className="mt-2 flex gap-1 border-t border-slate-100 pt-2">
            <button type="button" className="btn btn-secondary btn-sm flex-1" onClick={() => void add("attempt")}>+ New attempt</button>
            <button type="button" className="btn btn-secondary btn-sm flex-1" onClick={() => void add("correction")}>+ Corrections</button>
          </div>
          {view.overlayLayerIds.length > 0 && (
            <label className="mt-2 block text-xs text-slate-600">
              Faint layers: {Math.round(view.overlayOpacity * 100)}%
              <input type="range" min={10} max={80} value={Math.round(view.overlayOpacity * 100)} onChange={(e) => onView({ ...view, overlayOpacity: Number(e.target.value) / 100 })} className="w-full" />
            </label>
          )}
        </div>
      )}
    </div>
  );
}
