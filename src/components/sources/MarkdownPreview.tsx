import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { sanitizeHtml } from "@/lib/html-page";
import { headingId, highlight, renderMarkdownDocument } from "@/lib/markdown";
import { useStoredState } from "@/lib/hooks";
import { resolveCoursePath } from "@/lib/source-files";
import { formatSourceDocument } from "@/lib/source-document";
import "@/lib/source-document.css";
import { Icon } from "../Icons";

// A Markdown course file, read as a document (SourcePreview): rendered with the app's Markdown
// (maths, colours, callouts), raw HTML sanitised, front matter as a header, an outline of its
// headings, and the source a tap away. Pictures and links relative to the file resolve to the
// course folder on the Mac: a picture loads from the bridge, a link to another course file opens it.

/** Words a minute, for the reading time. */
const WPM = 220;

export function MarkdownPreview({ text, path, url, fileUrl, onOpenPath }: {
  text: string;
  /** The file's path in the course folder, which its relative references start from. */
  path: string;
  /** The file itself on the bridge, to download. */
  url: string;
  fileUrl(path: string): string;
  /** Opens another course file; false when the course has no file at that path. */
  onOpenPath?(path: string): boolean;
}) {
  const doc = useMemo(() => renderMarkdownDocument(text), [text]);
  const html = useMemo(() => sanitizeHtml(doc.html), [doc]);
  const [mode, setMode] = useStoredState<"rendered" | "source">("padsync.sources.md.mode", "rendered");
  const [contents, setContents] = useState(false);
  const [active, setActive] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [copied, setCopied] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const article = useRef<HTMLDivElement>(null);
  const outline = useMemo(() => doc.headings.filter((h) => h.level <= 3), [doc]);
  const top = Math.min(...outline.map((h) => h.level));
  const rendered = mode === "rendered";

  // Relative pictures load from the course folder; links to files that aren't there look it.
  useLayoutEffect(() => {
    const el = article.current;
    if (!el) return;
    formatSourceDocument(el);
    for (const img of el.querySelectorAll<HTMLImageElement>("img[data-src-path]")) {
      const p = resolveCoursePath(path, img.dataset.srcPath!);
      if (p) img.src = fileUrl(p);
      else img.alt ||= img.dataset.srcPath!;
    }
    for (const a of el.querySelectorAll<HTMLAnchorElement>("a[data-path]")) {
      if (!resolveCoursePath(path, a.dataset.path!)) a.dataset.missing = "";
      a.title ||= a.dataset.path!;
    }
  }, [html, rendered, path, fileUrl]);

  // The heading being read: the last one scrolled past the toolbar.
  useEffect(() => {
    const box = scroller.current;
    if (!box || !rendered || !outline.length) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const line = box.getBoundingClientRect().top + 72;
      let at: string | null = null;
      for (const h of outline) {
        const el = article.current?.querySelector(`#${CSS.escape(h.id)}`);
        if (el && el.getBoundingClientRect().top <= line) at = h.id;
      }
      setActive(at ?? outline[0].id);
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(update); };
    update();
    box.addEventListener("scroll", onScroll, { passive: true });
    return () => { box.removeEventListener("scroll", onScroll); cancelAnimationFrame(frame); };
  }, [outline, rendered]);

  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(""), 4000);
    return () => clearTimeout(t);
  }, [note]);

  const jump = (id: string) => {
    const el = article.current?.querySelector(`#${CSS.escape(id)}`) ?? article.current?.querySelector(`#${CSS.escape(headingId(id))}`);
    el?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
    setContents(false);
  };

  // In-page anchors scroll here; links to other course files open them.
  const click = (e: MouseEvent) => {
    const a = (e.target as Element).closest("a");
    if (!a) return;
    const ref = a.dataset.path;
    if (ref !== undefined) {
      e.preventDefault();
      const p = resolveCoursePath(path, ref);
      if (!p || !onOpenPath?.(p)) setNote(`“${ref}” isn't one of this course's files.`);
      return;
    }
    const href = a.getAttribute("href");
    if (href?.startsWith("#") && href.length > 1) {
      e.preventDefault();
      jump(decodeURIComponent(href.slice(1)));
    }
  };

  const toc = (
    <ul className="space-y-0.5 text-sm">
      {outline.map((h) => (
        <li key={h.id}>
          <button
            onClick={() => jump(h.id)}
            aria-current={active === h.id ? "location" : undefined}
            className="block w-full truncate rounded-md border-l-2 border-transparent py-1 pr-2 text-left text-slate-500 transition-colors hover:text-slate-900 aria-[current=location]:border-brand-600 aria-[current=location]:bg-brand-50 aria-[current=location]:font-medium aria-[current=location]:text-brand-800"
            style={{ paddingLeft: `${0.6 + (h.level - top) * 0.75}rem` }}
            title={h.text}
          >
            {h.text}
          </button>
        </li>
      ))}
    </ul>
  );

  return (
    <div ref={scroller} className="@container relative h-full overflow-y-auto" data-markdown-preview>
      <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-slate-200 bg-[var(--chrome-bg)] px-4 py-2">
        <div role="group" aria-label="Show" className="segmented">
          <button aria-pressed={rendered} onClick={() => setMode("rendered")}><Icon name="book" />Rendered</button>
          <button aria-pressed={!rendered} onClick={() => setMode("source")}><Icon name="code" />Source</button>
        </div>
        <span className="hidden truncate text-xs text-slate-500 @md:inline">
          {doc.words.toLocaleString()} words · {Math.max(1, Math.round(doc.words / WPM))} min read
        </span>
        <span className="ml-auto flex items-center gap-1">
          {rendered && outline.length > 1 && (
            <button className="btn btn-ghost btn-sm @4xl:hidden" aria-expanded={contents} onClick={() => setContents(!contents)}>
              <Icon name="list" />Contents
            </button>
          )}
          <button
            className="icon-btn h-8 w-8"
            aria-label="Copy the Markdown"
            title={copied ? "Copied" : "Copy the Markdown"}
            onClick={() => void navigator.clipboard?.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); })}
          >
            <Icon name={copied ? "tick" : "copy"} />
          </button>
          <a href={url} download className="icon-btn h-8 w-8" aria-label="Download" title="Download"><Icon name="download" /></a>
        </span>
        {contents && rendered && (
          <nav aria-label="Contents" className="card absolute right-4 top-full z-20 mt-1 max-h-80 w-72 overflow-y-auto p-2 shadow-lift @4xl:hidden">{toc}</nav>
        )}
      </div>

      {note && <p role="status" className="sticky top-14 z-10 mx-auto mt-3 w-fit rounded-full bg-amber-50 px-3 py-1 text-xs text-amber-800 shadow-card">{note}</p>}

      {rendered ? (
        <div className="mx-auto flex max-w-6xl gap-10 px-5 py-8 @lg:px-8 pointer-coarse:py-10">
          <article className="min-w-0 flex-1">
            <div className="mx-auto max-w-[46rem]">
              {!!doc.meta.length && (
                <dl className="mb-8 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm">
                  {doc.meta.map(([k, v], i) => (
                    <div key={i} className="contents">
                      <dt className="font-medium capitalize text-slate-500">{k}</dt>
                      <dd className="min-w-0 break-words text-slate-800">{v}</dd>
                    </div>
                  ))}
                </dl>
              )}
              {html ? (
                <div ref={article} onClick={click} className="md-doc source-document" dangerouslySetInnerHTML={{ __html: html }} />
              ) : (
                <p className="text-sm text-slate-500">This file is empty.</p>
              )}
            </div>
          </article>
          {outline.length > 1 && (
            <nav aria-label="Outline" className="sticky top-20 hidden max-h-[calc(100dvh-7rem)] w-56 shrink-0 self-start overflow-y-auto @4xl:block">
              <p className="mb-2 px-2.5 text-xs font-semibold uppercase tracking-wide text-slate-400">On this page</p>
              {toc}
            </nav>
          )}
        </div>
      ) : (
        <SourceView text={text} />
      )}
    </div>
  );
}

/** The file as written, highlighted, with line numbers. */
function SourceView({ text }: { text: string }) {
  const code = useMemo(() => highlight(text, "markdown"), [text]);
  const lines = text.split("\n").length;
  return (
    <div className="mx-auto max-w-5xl p-5 @lg:p-8">
      <div className="flex overflow-hidden rounded-xl border border-slate-200 bg-white font-mono text-sm leading-6">
        <pre aria-hidden className="shrink-0 select-none border-r border-slate-100 bg-slate-50 px-3 py-4 text-right text-slate-400">
          {Array.from({ length: lines }, (_, i) => i + 1).join("\n")}
        </pre>
        <pre className="hljs min-w-0 flex-1 overflow-x-auto px-4 py-4 !bg-transparent">
          <code dangerouslySetInnerHTML={{ __html: code }} />
        </pre>
      </div>
    </div>
  );
}
