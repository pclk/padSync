import { useEffect, useState } from "react";
import type { ChatFigure } from "@/lib/figures";
import { figureUrl } from "@/lib/page-callout";

/** A figure the AI cropped and annotated from the course's documents (lib/figures.ts), loaded from its job's files. */
export function FigureCard({ jobId, figure, citeLabel }: { jobId: string; figure: ChatFigure; citeLabel?: string }) {
  const [src, setSrc] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void figureUrl({ jobId, path: figure.image }).then((u) => live && setSrc(u));
    return () => {
      live = false;
    };
  }, [jobId, figure.image]);
  return (
    <figure className="mt-2 overflow-hidden rounded-xl border border-slate-200 bg-white" data-figure-card>
      {src ? (
        <img src={src} alt={figure.title} className="block h-auto w-full" style={figure.width && figure.height ? { aspectRatio: `${figure.width} / ${figure.height}` } : undefined} />
      ) : (
        <div className="flex h-24 items-center justify-center text-xs text-slate-500">{src === null ? "The figure couldn't be loaded." : "Loading the figure…"}</div>
      )}
      <figcaption className="px-3 py-2 text-xs text-slate-600">
        {figure.title}
        {citeLabel && <span className="ml-1 text-slate-500">· {citeLabel}</span>}
      </figcaption>
    </figure>
  );
}
