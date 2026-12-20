import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/Icons";
import "./figures.css";

// Emit hashed files in /assets/ for the offline manifest. The virtual guide
// module itself is built by Node, outside Vite's import.meta.glob transform.
const images = import.meta.glob<string>("../../../docs/developer/figures/*.svg", {
  query: "?url&no-inline", import: "default", eager: true,
});

export function resolveFigures(html: string) {
  return html.replace(/data-figure="(figures\/[a-z0-9-]+\.svg)"/g, (_, name) => {
    const src = images[`../../../docs/developer/${name}`];
    if (!src) throw new Error(`Missing guide figure ${name}`);
    return `src="${src}"`;
  });
}

/** A native modal keeps Escape, focus containment and return to the figure
 * button working with both pointer and keyboard navigation. */
export function DocFigures() {
  const modal = useRef<HTMLDialogElement>(null);
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const [zoom, setZoom] = useState(false);

  useEffect(() => {
    const open = (event: MouseEvent) => {
      const button = event.target instanceof Element && event.target.closest("button.doc-figure");
      const img = button && button.querySelector("img");
      if (!img) return;
      setImage(img);
      setZoom(false);
      modal.current?.showModal();
    };
    document.addEventListener("click", open);
    return () => document.removeEventListener("click", open);
  }, []);

  return (
    <dialog ref={modal} className="doc-viewer" aria-label="Enlarged diagram"
      onClose={() => setImage(null)}
      onClick={(event) => { if (event.target === event.currentTarget) modal.current?.close(); }}>
      <div className="flex items-center justify-end gap-2 px-3 py-2">
        <button type="button" className="btn btn-ghost" onClick={() => setZoom(!zoom)}>
          <Icon name={zoom ? "minus" : "plus"} />{zoom ? "Fit" : "Zoom in"}
        </button>
        <button type="button" className="btn btn-ghost" onClick={() => modal.current?.close()}>
          <Icon name="x" />Close
        </button>
      </div>
      {image && (
        <figure className="overflow-auto overscroll-contain">
          <div className="overflow-auto" tabIndex={0} role="region" aria-label="Diagram">
            <img src={image.src} alt={image.alt} className={zoom ? "zoomed" : ""} />
          </div>
          <figcaption className="px-5 py-3 text-sm text-slate-600">{image.alt}</figcaption>
        </figure>
      )}
    </dialog>
  );
}
