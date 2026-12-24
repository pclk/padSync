import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { artifactImage, isOwnLayout, loadArtifact, revealContent, type Artifact } from "@/lib/artifacts";
import type { LiveSheet } from "@/lib/fold-sheet";
import { hasPrintedContent, layoutRevision } from "@/lib/layout-revision";
import { renderMarkdown } from "@/lib/markdown";
import type { FoldLine, PageOpening, Slice } from "@/lib/page-opening";
import { PAGE_WIDTH, type Block, type SectionData } from "@/lib/types";

// An annotated printed page drawn from its canonical artifact (native app plan §6.2), when
// that artifact isn't this page's own layout: an iPad laid it out first and the ink was written on
// that. Its controls (reveals, lines, links) come from the artifact's tap regions. A reveal never moves
// the page; a drop-down's line opens in it, cut out of the artifact's fold sheet (page-opening.ts), or out of
// the page's own HTML when no device has made one.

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

interface Drawn { src: string; from: number; to: number }

/** An artifact, or its part between two y, as an image; the last one stays until the next is drawn. */
function useImage(art: Artifact | null, scale: number, from: number, to: number): Drawn | null {
  const [drawn, setDrawn] = useState<(Drawn & { art: Artifact }) | null>(null);
  useEffect(() => {
    if (!art || to <= from) return;
    let live = true;
    void artifactImage(art, scale, from, to).then((src) => {
      if (live) setDrawn({ art, src, from, to });
      else URL.revokeObjectURL(src);
    }).catch(() => {});
    return () => { live = false; };
  }, [art, scale, from, to]);
  useEffect(() => { const src = drawn?.src; return () => { if (src) URL.revokeObjectURL(src); }; }, [drawn]);
  return drawn && drawn.art === art ? drawn : null;
}

/** Part of the page as laid out here, every line open, `from` down it. */
function OwnSlice({ page, from }: { page: HTMLElement; from: number }) {
  const at = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { at.current?.replaceChildren(page.cloneNode(true)); }, [page]);
  return <div ref={at} inert className="absolute left-0 select-none" style={{ top: -from, width: PAGE_WIDTH }} />;
}

export function ArtifactPage({ art, sheet, opening, lines, onLine, blocks, zoom }: {
  art: Artifact;
  /** Its fold sheet, or the page as laid out here with its lines open, once it's here; and the page with its
   *  lines as they are. */
  sheet: Artifact | LiveSheet | null;
  opening: PageOpening | null;
  lines: FoldLine[];
  onLine: (n: number) => void;
  blocks: Block[];
  zoom: number;
}) {
  const [open, setOpen] = useState<{ i: number; title: string; html: string } | null>(null);
  const scale = Math.min(4, Math.max(1, Math.ceil((typeof window === "undefined" ? 1 : window.devicePixelRatio || 1) * zoom * 2) / 2));
  const { g, slices, from, to } = useMemo(() => {
    const cut = opening?.isOpen ? opening : null;
    const slices: Slice[] = cut?.slices() ?? [{ sheet: false, from: 0, to: art.geometry.snapshotHeight, top: 0 }];
    const held = slices.filter((s) => s.sheet);
    return { g: cut?.geometry() ?? art.geometry, slices, from: Math.floor(Math.min(...held.map((s) => s.from), Infinity)), to: Math.ceil(Math.max(...held.map((s) => s.to), 0)) };
  }, [art, opening]);
  const page = useImage(art, scale, 0, art.geometry.snapshotHeight);
  const own = sheet && "page" in sheet ? sheet.page : null;
  const held = useImage(to > 0 && sheet && "pdf" in sheet ? sheet : null, scale, to > 0 ? from : 0, to);
  return (
    <div data-artifact={art.revision} data-artifact-producer={g.producer} className="absolute left-0 top-0" style={{ width: g.width, height: g.snapshotHeight }}>
      {slices.map((s, i) => {
        const image = s.sheet ? held : page;
        const place = { top: s.top, width: g.width, height: s.to - s.from };
        if (s.sheet && own) return <div key={i} data-slice="sheet" className="pointer-events-none absolute left-0 overflow-hidden bg-white" style={place}><OwnSlice page={own} from={s.from} /></div>;
        return image && (
          <div key={i} data-slice={s.sheet ? "sheet" : "page"} className="pointer-events-none absolute left-0 overflow-hidden" style={place}>
            <img src={image.src} alt="" draggable={false} className="absolute left-0 max-w-none select-none" style={{ top: image.from - s.from, width: g.width, height: image.to - image.from }} />
          </div>
        );
      })}
      {lines.map((l) => (
        <button key={l.key} type="button" aria-label={l.title} aria-expanded={l.open} data-artifact-action="fold"
          onPointerDown={(e) => e.stopPropagation()} onClick={() => onLine(l.n)}
          className="absolute z-10 rounded-sm" style={{ left: l.x, top: l.y, width: l.w, height: l.h }} />
      ))}
      {g.actions.map((a, i) => {
        if (!["reveal", "link"].includes(a.kind) || !a.w || !a.h) return null;
        const label = a.kind === "reveal" ? `Show ${String(a.data?.label ?? "answer")}` : String(a.data?.text ?? a.data?.href ?? "");
        const act = () => {
          if (open?.i === i) { setOpen(null); return; }
          if (a.kind === "link" && typeof a.data?.href === "string") { window.open(a.data.href, "_blank", "noopener"); return; }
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
      {open && g.actions[open.i] && (
        <div role="region" aria-label={open.title} data-reveal-card onPointerDown={(e) => e.stopPropagation()}
          className="absolute z-20 max-h-[420px] w-[min(520px,90vw)] overflow-auto rounded-xl border border-slate-200 bg-white/95 p-3 text-[16px] text-slate-800 shadow-lg"
          style={{ left: g.actions[open.i].x, top: g.actions[open.i].y + g.actions[open.i].h + 4 }}>
          <div className="mb-1 font-semibold">{open.title}</div>
          <div className="prose-pad" dangerouslySetInnerHTML={{ __html: open.html }} />
        </div>
      )}
    </div>
  );
}
