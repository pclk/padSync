import { useEffect, useState } from "react";
import { artifactImage, isOwnLayout, loadArtifact, revealContent, type Artifact } from "@/lib/artifacts";
import { hasPrintedContent, layoutRevision } from "@/lib/layout-revision";
import { renderMarkdown } from "@/lib/markdown";
import { foldAt, type PageFold } from "@/lib/page-folds";
import type { Block, HtmlSide, SectionData } from "@/lib/types";
import { FoldCard } from "./FoldCard";
import { htmlPx } from "./SectionContent";

// An annotated printed page drawn from its canonical artifact (docs/native-app-plan.md §6.2), when
// that artifact isn't this page's own layout: an iPad laid it out first and the ink was written on
// that. Its controls (reveals, folds, links) come from the artifact's tap regions; the page never
// moves, open or closed.

/** The revision's artifact to draw instead of the live layout, or null (draw live). */
export function useForeignArtifact(data: SectionData, index: number, annotated: boolean): Artifact | null {
  const [art, setArt] = useState<Artifact | null>(null);
  const wanted = annotated && hasPrintedContent(data);
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    void layoutRevision(data, index).then(loadArtifact).then((a) => { if (live) setArt(a && !isOwnLayout(a.geometry) ? a : null); }).catch(() => {});
    return () => { live = false; };
  }, [wanted, data, index]);
  return wanted ? art : null;
}

export function ArtifactPage({ art, blocks, html, zoom }: { art: Artifact; blocks: Block[]; html?: HtmlSide; zoom: number }) {
  const [src, setSrc] = useState<string | null>(null);
  const [open, setOpen] = useState<{ i: number; title: string; html: string } | { i: number; fold: PageFold; room: number } | null>(null);
  const scale = Math.min(4, Math.max(1, Math.ceil((typeof window === "undefined" ? 1 : window.devicePixelRatio || 1) * zoom * 2) / 2));
  useEffect(() => {
    let live = true, url: string | null = null;
    void artifactImage(art, scale).then((u) => { url = u; if (live) setSrc(u); else URL.revokeObjectURL(u); }).catch(() => {});
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [art, scale]);
  const g = art.geometry;
  return (
    <div data-artifact={art.revision} data-artifact-producer={g.producer} className="absolute left-0 top-0" style={{ width: g.width, height: g.snapshotHeight }}>
      {src && <img src={src} alt="" draggable={false} className="pointer-events-none absolute left-0 top-0 select-none" style={{ width: g.width, height: g.snapshotHeight }} />}
      {g.actions.map((a, i) => {
        // A drop-down inside a closed one has no place on the page: it opens inside the other's card.
        if (!["reveal", "fold", "link"].includes(a.kind) || !a.w || !a.h) return null;
        const label = a.kind === "reveal" ? `Show ${String(a.data?.label ?? "answer")}` : String(a.data?.text ?? a.data?.href ?? "");
        const act = () => {
          if (open?.i === i) { setOpen(null); return; }
          if (a.kind === "link" && typeof a.data?.href === "string") { window.open(a.data.href, "_blank", "noopener"); return; }
          if (a.kind === "fold") {
            // Every summary was measured, in the page's order: the nth is the nth in its HTML.
            const fold = html && foldAt(html.body, g.actions.slice(0, i).filter((x) => x.kind === "fold").length);
            setOpen(fold ? { i, fold, room: (window.innerHeight * 0.75) / zoom } : { i, title: String(a.data?.text ?? ""), html: renderMarkdown(String(a.data?.body ?? "")) });
            return;
          }
          const c = revealContent(blocks, Number(a.data?.block), Number(a.data?.n));
          if (c) setOpen({ i, title: c.title, html: renderMarkdown(c.markdown) });
        };
        return (
          <button
            key={i}
            type="button"
            aria-label={label}
            data-artifact-action={a.kind}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={act}
            className="absolute z-10 rounded-full"
            style={{ left: a.x, top: a.y, width: a.w, height: a.h }}
          />
        );
      })}
      {open && (() => {
        const a = g.actions[open.i];
        if ("fold" in open) return html && <FoldCard fold={open.fold} css={html.css} x={16} y={a.y + a.h + 4} width={Math.max(480, htmlPx(html) - 32)} maxHeight={open.room} onClose={() => setOpen(null)} />;
        return (
          <div role="region" aria-label={open.title} data-reveal-card onPointerDown={(e) => e.stopPropagation()}
            className="absolute z-20 max-h-[420px] w-[min(520px,90vw)] overflow-auto rounded-xl border border-slate-200 bg-white/95 p-3 text-[16px] text-slate-800 shadow-lg"
            style={{ left: a.x, top: a.y + a.h + 4 }}>
            <div className="mb-1 font-semibold">{open.title}</div>
            <div className="prose-pad" dangerouslySetInnerHTML={{ __html: open.html }} />
          </div>
        );
      })()}
    </div>
  );
}
