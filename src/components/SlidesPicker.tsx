import type { SlidesChoice } from "@/lib/pdf-meta";
import { paperStyle } from "@/lib/paper";
import type { Template } from "@/lib/types";

const PAPERS: { id: Template; label: string }[] = [{ id: "plain", label: "Blank" }, { id: "dots", label: "Dotted" }, { id: "lines", label: "Lined" }, { id: "grid", label: "Grid" }];
const KEY = "padsync.slides";

/** How slides went in the last PDF imported on this device; across the page until one is chosen. */
export function lastSlides(): SlidesChoice {
  try {
    const [size, paper] = (localStorage.getItem(KEY) ?? "").split(" ");
    return { half: size === "half", paper: PAPERS.some((p) => p.id === paper) ? (paper as Template) : "dots" };
  } catch { return { half: false, paper: "dots" }; }
}
export function keepSlides(c: SlidesChoice) {
  try { localStorage.setItem(KEY, `${c.half ? "half" : "full"} ${c.paper}`); } catch { /* private window */ }
}

/** Slides on the left half of each page, or as wide as it: the two pages drawn. `half` null: neither yet. */
export function SlideSizes({ half, paper, disabled, onChange }: { half: boolean | null; paper: Template; disabled?: boolean; onChange: (half: boolean) => void }) {
  return (
    <div role="radiogroup" aria-label="Slides" className="grid max-w-md grid-cols-2 gap-2">
      {[true, false].map((h) => (
        <button key={String(h)} type="button" role="radio" aria-checked={half === h} disabled={disabled} data-slides={h ? "half" : "full"} onClick={() => onChange(h)}
          className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-slate-200 p-2 text-left hover:border-slate-400 disabled:opacity-50 aria-checked:border-brand-500 aria-checked:ring-2 aria-checked:ring-brand-200">
          {/* `paper` on the whole picture: pages and slides stay light in the dark theme. */}
          <span aria-hidden className="paper relative block h-[45px] w-20 shrink-0 overflow-hidden rounded-sm border border-slate-200">
            <span className="paper block" style={{ ...paperStyle(paper, "white", "normal"), width: 267, height: 150, transform: "scale(0.3)", transformOrigin: "0 0" }} />
            <span className={`absolute left-0 top-0 flex flex-col gap-[3px] border-slate-300 bg-slate-100 ${h ? "h-1/2 w-1/2 border-b border-r p-1" : "h-full w-full p-2"}`}>
              <span className="block h-[3px] w-2/3 rounded-full bg-slate-500" />
              <span className="block h-[2px] w-full rounded-full bg-slate-300" />
              <span className="block h-[2px] w-4/5 rounded-full bg-slate-300" />
            </span>
          </span>
          {/* Beside the picture, or under it in a narrow dialog. */}
          <span className="min-w-28 flex-1">
            <span className="block text-sm font-medium text-slate-800">{h ? "Left half" : "Full width"}</span>
            <span className="block text-xs text-slate-500">{h ? "Write on the right" : "Write on the slide"}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

/** For PDFs about to be notebooks: the size, and the paper around a slide on the left half. */
export function SlidesPicker({ value, disabled, onChange }: { value: SlidesChoice; disabled?: boolean; onChange: (c: SlidesChoice) => void }) {
  return (
    <fieldset disabled={disabled} className="space-y-2">
      <legend className="mb-1.5 text-sm font-medium text-slate-800">Slides in a PDF</legend>
      <SlideSizes half={value.half} paper={value.paper} disabled={disabled} onChange={(half) => onChange({ ...value, half })} />
      {value.half && (
        <div role="radiogroup" aria-label="Paper around the slide" className="segmented">
          {PAPERS.map((p) => <button key={p.id} type="button" role="radio" aria-checked={value.paper === p.id} onClick={() => onChange({ ...value, paper: p.id })}>{p.label}</button>)}
        </div>
      )}
    </fieldset>
  );
}
