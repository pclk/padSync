import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { anchorPage, clock, resolveAnchor, type CitationAnchor, type Region, type Resolution } from "@/lib/citations";
import { db } from "@/lib/db";
import { useLecternHost, type LecternHost } from "@/lib/lectern";
import { openPdf, pdfEngine, storedPdfs } from "@/lib/pdf";
import { sourceFileUrl } from "@/lib/source-files";
import type { SectionEntity, SourceEntity } from "@/lib/types";
import { Icon } from "./Icons";
const LecturePlayer = lazy(() => import("./lecture/LecturePlayer").then((m) => ({ default: m.LecturePlayer })));

// The source a citation names, opened beside the answer or card that cited it (FT-017): the cited
// page of a PDF or slide deck with its region marked, a recording at the cited moment, or a
// notebook page — or, when it can't be reached, the reference in full and why. Back returns to the
// answer or card as it was (they stay mounted underneath).

/** One page of a PDF, the region marked: from this device's copy, or the Mac's file. */
export function PdfPageView({ load, page, region, label }: { load: () => Promise<PDFDocumentProxy>; page: number; region?: Region; label: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState("");
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const doc = await load();
        const p = await doc.getPage(Math.min(doc.numPages, page));
        const width = canvas.current?.parentElement?.clientWidth || 560;
        const v1 = p.getViewport({ scale: 1 });
        const scale = (width / v1.width) * (window.devicePixelRatio || 1);
        const v = p.getViewport({ scale });
        const c = canvas.current;
        if (!live || !c) return;
        c.width = v.width;
        c.height = v.height;
        await p.render({ canvasContext: c.getContext("2d")!, viewport: v, canvas: c }).promise;
        if (live) setSize({ w: width, h: (width * v1.height) / v1.width });
      } catch (e) {
        if (live) setError((e as Error).message || "Couldn't open the PDF");
      }
    })();
    return () => { live = false; };
  }, [load, page]);
  if (error) return <p role="alert" className="text-sm text-rose-700">{error}</p>;
  return (
    <figure className="relative" data-citation-page={page}>
      <canvas ref={canvas} aria-label={label} role="img" className="w-full rounded border border-slate-200 bg-white" style={size ? { height: size.h } : undefined} />
      {region && size && (
        <div data-citation-region aria-hidden="true" className="pointer-events-none absolute rounded border-2 border-amber-500 bg-amber-300/25"
          style={{ left: `${region.x * 100}%`, top: `${region.y * 100}%`, width: `${region.w * 100}%`, height: `${region.h * 100}%` }} />
      )}
      {!size && <figcaption className="text-sm text-slate-500">Opening page {page}…</figcaption>}
    </figure>
  );
}

function SectionView({ notebookId, sectionId }: { notebookId: string; sectionId: string }) {
  const [s, setS] = useState<SectionEntity | null>(null);
  useEffect(() => { void db.entities.get(sectionId).then((r) => setS((r as SectionEntity) ?? null)); }, [sectionId]);
  if (!s) return null;
  const text = s.data.blocks.map((b) => ("text" in b ? b.text : "")).join("\n\n").slice(0, 2000);
  return (
    <div className="space-y-2 text-sm">
      <p className="font-medium text-slate-900">{s.data.title ?? "Untitled page"}</p>
      {text && <p className="whitespace-pre-wrap text-slate-700">{text}</p>}
      <a className="btn btn-secondary btn-sm" href={`/notebook?id=${encodeURIComponent(notebookId)}#section-${encodeURIComponent(sectionId)}`}>Open the page</a>
    </div>
  );
}

/** What this device can reach for the anchor, checked once it opens. */
function useResolution(anchor: CitationAnchor, host: LecternHost | null, hostKnown: boolean): Resolution | null {
  const [r, setR] = useState<Resolution | null>(null);
  useEffect(() => {
    if (!hostKnown) return;
    let live = true;
    void (async () => {
      if (anchor.kind === "excerpt") {
        setR({ status: "ready", via: "excerpt" });
        return;
      }
      const source = anchor.kind !== "section" && anchor.sourceId ? ((await db.entities.get(anchor.sourceId)) as SourceEntity | undefined) : undefined;
      const cached = anchor.kind !== "section" && anchor.kind !== "recording" && anchor.documentId ? await storedPdfs([anchor.documentId]) : new Set<string>();
      const section = anchor.kind === "section" ? await db.entities.get(anchor.sectionId) : undefined;
      const res = resolveAnchor(anchor, {
        sourceState: () => (source ? (source.deleted || source.data.state === "deleted" ? "deleted" : "live") : undefined),
        pdfCached: (id) => cached.has(id),
        bridge: !!host,
        sectionExists: () => !!section && !section.deleted,
      });
      if (live) setR(res);
    })();
    return () => { live = false; };
  }, [anchor, host, hostKnown]);
  return r;
}

export function CitationViewer({ anchor, onBack, backLabel }: { anchor: CitationAnchor; onBack(): void; backLabel: string }) {
  const needsHost = anchor.kind === "recording" || (anchor.kind !== "section" && anchor.kind !== "excerpt" && !!anchor.course && !!anchor.path);
  const [hostState] = useLecternHost(needsHost);
  const host = hostState.status === "ready" ? hostState.host : null;
  const resolution = useResolution(anchor, host, !needsHost || hostState.status !== "loading");
  const page = anchorPage(anchor);
  const load = useMemo(() => {
    if (anchor.kind === "recording" || anchor.kind === "section" || anchor.kind === "excerpt") return null;
    if (resolution?.status === "ready" && resolution.via === "cached-pdf" && anchor.documentId) return () => openPdf(anchor.documentId!);
    if (resolution?.status === "ready" && resolution.via === "bridge-file" && host && anchor.course && anchor.path) {
      const url = sourceFileUrl(host, anchor.course, anchor.path);
      return () => pdfEngine().then((pdf) => pdf.getDocument({ url, disableAutoFetch: true }).promise);
    }
    return null;
  }, [anchor, resolution, host]);
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => back.current?.focus(), []);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") onBack(); };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onBack]);
  return (
    <section aria-label={`Source: ${anchor.label}`} data-citation-viewer={anchor.kind} className="flex h-full min-h-0 flex-col bg-white">
      <header className="flex items-center gap-2 border-b border-slate-200 px-3 py-2">
        <button ref={back} type="button" className="btn btn-ghost btn-sm" onClick={onBack} data-citation-back><Icon name="back" />{backLabel}</button>
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-slate-800" title={anchor.label}>{anchor.label}</span>
      </header>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {!resolution ? <p className="text-sm text-slate-500">Finding the source…</p>
          : resolution.status === "unavailable" ? (
            <div role="status" data-citation-unavailable className="space-y-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm">
              <p className="font-medium text-amber-900">Can’t open this source here</p>
              <p className="text-slate-800">{anchor.label}{anchor.kind === "recording" ? ` (${clock(anchor.t)})` : ""}</p>
              {anchor.quote && <blockquote className="border-l-2 border-amber-300 pl-2 text-slate-700">{anchor.quote}</blockquote>}
              <p className="text-xs text-slate-600">{resolution.reason}</p>
            </div>
          ) : anchor.kind === "excerpt" ? (
            <p className="text-xs text-slate-500">Excerpt saved with this answer</p>
          ) : anchor.kind === "recording" && host ? (
            <Suspense fallback={<p className="text-sm text-slate-500">Loading player…</p>}>
              <LecturePlayer host={host} target={{ module: anchor.module, id: anchor.recordingId, t: anchor.t, n: 1 }} order={[]} onOpen={() => {}} />
            </Suspense>
          ) : anchor.kind === "section" ? (
            <SectionView notebookId={anchor.notebookId} sectionId={anchor.sectionId} />
          ) : load ? (
            <PdfPageView load={load} page={page} region={anchor.kind === "pdf" ? anchor.region : undefined} label={anchor.label} />
          ) : null}
        {resolution?.status === "ready" && anchor.quote && <blockquote className="border-l-2 border-slate-200 pl-2 text-sm text-slate-600">{anchor.quote}</blockquote>}
      </div>
    </section>
  );
}
