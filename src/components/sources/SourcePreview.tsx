import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { loadPdfBlob, pdfEngine } from "@/lib/pdf";
import { previewKind, sourceFileUrl, sourcePdfId } from "@/lib/source-files";
import { MarkdownPreview } from "./MarkdownPreview";
import type { LecternHost } from "@/lib/lectern";
import type { SourceEntity } from "@/lib/types";

// The Sources page's middle (SourcesView): the file picked on the left, read from the PDF store or the Mac's bridge.
// PDFs render page by page as they scroll into view; the page on screen and its text go to the
// chat (`onText`). Text shows as it is, Markdown as a document (MarkdownPreview), pictures, videos and
// audio play from the bridge; anything else says what it is.

/** A file's text for the chat: what it is and the text. */
export type PreviewText = { label: string; body: string } | null;

export function SourcePreview({ host, course, source, onText, onOpenPath, location }: {
  location?: {page?: number; seconds?: number};
  host: LecternHost | null;
  course: string;
  source: SourceEntity;
  onText(t: PreviewText): void;
  /** Opens another course file (a Markdown link to it); false when there is none at that path. */
  onOpenPath?(path: string): boolean;
}) {
  const media = useRef<HTMLMediaElement | null>(null);
  useEffect(() => {
    if (media.current && location?.seconds != null) media.current.currentTime = location.seconds;
  }, [location]);
  const kind = previewKind(source.data.name);
  if (source.data.state === "deleted") return <Empty>This file is gone from the course folder on the Mac.</Empty>;
  const url = host ? sourceFileUrl(host, course, source.data.path) : "";
  if (kind === "pdf") {
    const id = sourcePdfId(source);
    return <PdfPreview key={`${id}:${url}`} id={id} url={url} onText={onText} location={location} />;
  }
  if (!host) return <Empty>Open padSync on your Mac to view this file.</Empty>;
  switch (kind) {
    case "markdown":
    case "text":
      return (
        <TextPreview key={url} url={url} markdown={kind === "markdown"} onText={onText}>
          {(text) => <MarkdownPreview text={text} path={source.data.path} url={url} fileUrl={(p) => sourceFileUrl(host, course, p)} onOpenPath={onOpenPath} />}
        </TextPreview>
      );
    case "image":
      return (
        <Frame onMount={() => onText(null)}>
          <img src={url} alt={source.data.name} className="mx-auto max-h-full max-w-full rounded-lg shadow-card" />
        </Frame>
      );
    case "video":
      return <Frame onMount={() => onText(null)}><video ref={node => {media.current = node;}} src={url} controls preload="metadata" className="mx-auto max-h-full max-w-full rounded-lg bg-black" /></Frame>;
    case "audio":
      return <Frame onMount={() => onText(null)}><audio ref={node => {media.current = node;}} src={url} controls className="mx-auto w-full max-w-xl" /></Frame>;
    default:
      return <NoPreview name={source.data.name} url={url} onText={onText} />;
  }
}

function Frame({ children, onMount }: { children: React.ReactNode; onMount(): void }) {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(onMount, []);
  return <div className="flex h-full items-center justify-center p-6">{children}</div>;
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="flex h-full items-center justify-center p-8 text-center text-sm text-slate-500">{children}</div>;
}

function NoPreview({ name, url, onText }: { name: string; url: string; onText(t: PreviewText): void }) {
  useEffect(() => onText(null), [onText]);
  return (
    <Empty>
      <span>
        No preview for {name.split(".").pop()?.toUpperCase() ?? "this"} files.{" "}
        <a href={url} className="text-brand-700 underline" download>
          Download it
        </a>
      </span>
    </Empty>
  );
}

/** A text file from the bridge; `children` renders Markdown (MarkdownPreview), plain text shows as it is. */
function TextPreview({ url, markdown, onText, children }: { url: string; markdown: boolean; onText(t: PreviewText): void; children(text: string): React.ReactNode }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    fetch(url)
      .then(async (r) => {
        if (!r.ok) throw new Error(`The Mac answered ${r.status}`);
        return r.text();
      })
      .then((t) => {
        if (!live) return;
        setText(t);
        onText({ label: "The whole file", body: t });
      })
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [url, onText]);
  if (error) return <Empty>{error}</Empty>;
  if (text === null) return <Empty>Loading…</Empty>;
  if (markdown) return children(text);
  return (
    <div className="mx-auto max-w-3xl p-6 pointer-coarse:p-8">
      <pre className="overflow-x-auto whitespace-pre-wrap rounded-2xl border border-slate-200 bg-white p-5 text-sm leading-relaxed text-slate-800">{text}</pre>
    </div>
  );
}

/** Pages either side of the one on screen that the chat also gets. */
const CONTEXT_PAGES = 1;

function PdfPreview({ id, url, onText, location }: { id?: string; location?: {page?:number}; url: string; onText(t: PreviewText): void }) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [ratio, setRatio] = useState(1.294);
  const [error, setError] = useState("");
  const [page, setPage] = useState(1);
  const scroller = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);

  useEffect(() => {
    let live = true;
    let loaded: PDFDocumentProxy | null = null;
    const controller = new AbortController();
    void pdfEngine()
      .then(async (pdf) => {
        if (id) {
          try {
            const data = await (await loadPdfBlob(id, controller.signal)).arrayBuffer();
            return pdf.getDocument({ data }).promise;
          } catch {
            if (!url || !live) throw new Error("Open padSync on the Mac to finish uploading this file.");
          }
        }
        return pdf.getDocument({ url, disableAutoFetch: true }).promise;
      })
      .then(async (d) => {
        loaded = d;
        if (!live) return void d.loadingTask.destroy();
        const first = (await d.getPage(1)).getViewport({ scale: 1 });
        setRatio(first.height / first.width);
        setDoc(d);
      })
      .catch((e: Error) => live && setError(`Couldn't open the PDF: ${e.message}`));
    return () => {
      live = false;
      controller.abort();
      void loaded?.loadingTask.destroy();
    };
  }, [id, url]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.min(1100, el.clientWidth - 48)));
    ro.observe(el);
    return () => ro.disconnect();
  }, [doc]);

  useEffect(() => {
    if (!doc || !location?.page) return;
    const row = scroller.current?.querySelector<HTMLElement>(`[data-page="${location.page}"]`);
    if (row) row.scrollIntoView({block:"start"});
  }, [doc, location, width]);

  // The page on screen, and its text (and its neighbours') for the chat, once it settles.
  useEffect(() => {
    if (!doc) return;
    let live = true;
    const t = setTimeout(async () => {
      const from = Math.max(1, page - CONTEXT_PAGES);
      const to = Math.min(doc.numPages, page + CONTEXT_PAGES);
      const parts: string[] = [];
      for (let n = from; n <= to; n++) {
        const content = await (await doc.getPage(n)).getTextContent();
        parts.push(`### Page ${n}\n\n${content.items.map((i) => ("str" in i ? i.str + (i.hasEOL ? "\n" : " ") : "")).join("").trim()}`);
      }
      if (live) onText({ label: `Page ${page} of ${doc.numPages} on screen (with pages ${from}–${to})`, body: parts.join("\n\n") });
    }, 400);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [doc, page, onText]);

  if (error) return <Empty>{error}</Empty>;
  if (!doc) return <Empty>Opening the PDF…</Empty>;
  const jump = (n: number) => scroller.current?.querySelector(`[data-page="${Math.min(doc.numPages, Math.max(1, n))}"]`)?.scrollIntoView();
  return (
    <div className="relative h-full">
      <div ref={scroller} className="h-full overflow-y-auto bg-slate-100 px-6 py-6" data-pdf-preview>
        {Array.from({ length: doc.numPages }, (_, i) => (
          <PdfPage key={i} doc={doc} n={i + 1} width={width} ratio={ratio} root={scroller} onVisible={setPage} />
        ))}
      </div>
      <form
        className="absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full bg-slate-900/85 px-3 py-1 text-xs text-white shadow-lift"
        onSubmit={(e) => {
          e.preventDefault();
          jump(Number(new FormData(e.currentTarget).get("page")));
        }}
      >
        <span>Page</span>
        <input key={page} name="page" defaultValue={page} inputMode="numeric" aria-label="Go to page" className="w-12 rounded bg-white/15 px-1 py-0.5 text-center tabular-nums outline-none" />
        <span className="tabular-nums">of {doc.numPages}</span>
      </form>
    </div>
  );
}

function PdfPage({ doc, n, width, ratio, root, onVisible }: { doc: PDFDocumentProxy; n: number; width: number; ratio: number; root: React.RefObject<HTMLDivElement | null>; onVisible(n: number): void }) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(false);
  const [h, setH] = useState(width * ratio);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    // Rendered a screen ahead, dropped when far away: a textbook has a thousand pages.
    const near = new IntersectionObserver(([e]) => setNear(e.isIntersecting), { root: root.current, rootMargin: "100% 0px" });
    const seen = new IntersectionObserver(([e]) => e.isIntersecting && onVisible(n), { root: root.current, threshold: 0.5 });
    near.observe(el);
    seen.observe(el);
    return () => {
      near.disconnect();
      seen.disconnect();
    };
  }, [root, n, onVisible]);

  useEffect(() => {
    const c = canvas.current;
    if (!near || !c) return;
    let task: { cancel(): void; promise: Promise<void> } | null = null;
    let live = true;
    void doc.getPage(n).then((p) => {
      if (!live) return;
      const base = p.getViewport({ scale: 1 });
      const scale = width / base.width;
      const vp = p.getViewport({ scale: scale * (window.devicePixelRatio || 1) });
      c.width = vp.width;
      c.height = vp.height;
      setH(width * (base.height / base.width));
      task = p.render({ canvas: c, canvasContext: c.getContext("2d")!, viewport: vp });
      task.promise.catch(() => {});
    });
    return () => {
      live = false;
      task?.cancel();
      c.width = c.height = 0;
    };
  }, [near, doc, n, width]);

  return (
    <div ref={box} data-page={n} className="relative mx-auto mb-4 bg-white shadow-card" style={{ width, height: h }}>
      {near && <canvas ref={canvas} className="block h-full w-full" />}
      <span className="absolute -left-1 top-1 -translate-x-full text-xs tabular-nums text-slate-400">{n}</span>
    </div>
  );
}
