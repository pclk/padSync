import { useState } from "react";
import {
  LINE_WEIGHT_IDS, LINE_WEIGHTS, PAGE_SIZE_IDS, PAGE_SIZES, PAPER_COLOR_IDS, PAPER_COLORS, PAPER_PATTERNS, PAPER_PRESETS, TEMPLATE_IDS,
  paperStyle, type PaperChoice, type PaperPattern,
} from "@/lib/paper";
import { PAGE_WIDTH, type Template } from "@/lib/types";
import { Dialog } from "./Dialog";
import { SlideSizes } from "./SlidesPicker";

const GROUPS: PaperPattern["group"][] = ["Basic", "Ruled", "Grid", "Special"];
const same = (a: PaperChoice, b: PaperChoice) => a.template === b.template && a.color === b.color && a.weight === b.weight && a.size === b.size;

/** A piece of the page at `scale`, from its top-left corner (`full`: the whole page, to see its shape). */
export function PaperSample({ paper, width, height, scale, full }: { paper: Omit<PaperChoice, "size"> & { size?: PaperChoice["size"] }; width: number; height?: number; scale: number; full?: boolean }) {
  const pageH = PAGE_SIZES[paper.size ?? "screen"].height;
  const innerW = full ? PAGE_WIDTH : width / scale;
  const innerH = full ? pageH : (height ?? width) / scale;
  const s = full ? width / PAGE_WIDTH : scale;
  return (
    <div aria-hidden className="overflow-hidden" style={{ width, height: full ? Math.round(pageH * s) : height ?? width }}>
      <div className="paper" style={{ ...paperStyle(paper.template, paper.color, paper.weight), width: innerW, height: innerH, transform: `scale(${s})`, transformOrigin: "0 0" }} />
    </div>
  );
}

/** Pattern, colour, line weight and page size, with ready-made presets. */
export function PaperPicker({ value, onChange, sizes = true, presets = true }: { value: PaperChoice; onChange: (v: PaperChoice) => void; sizes?: boolean; presets?: boolean }) {
  const set = (patch: Partial<PaperChoice>) => onChange({ ...value, ...patch });
  const patterned = !!PAPER_PATTERNS[value.template].tile || !!PAPER_PATTERNS[value.template].decor;
  return (
    <div className="space-y-4">
      {presets && (
        <fieldset>
          <legend className="mb-1.5 text-sm font-medium text-slate-800">Start from</legend>
          <div className="flex flex-wrap gap-1.5">
            {PAPER_PRESETS.map((p) => (
              <button key={p.label} type="button" aria-pressed={same(p.paper, value)} onClick={() => onChange(p.paper)}
                className="rounded-full border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:border-slate-400 aria-pressed:border-brand-500 aria-pressed:bg-brand-50 aria-pressed:text-brand-700">
                {p.label}
              </button>
            ))}
          </div>
        </fieldset>
      )}

      <fieldset>
        <legend className="mb-1.5 text-sm font-medium text-slate-800">Paper</legend>
        <div role="radiogroup" aria-label="Paper" className="space-y-2.5">
          {GROUPS.map((g) => (
            <div key={g}>
              <div className="mb-1 text-xs font-semibold tracking-wide text-slate-500 uppercase">{g}</div>
              <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                {TEMPLATE_IDS.filter((t) => PAPER_PATTERNS[t].group === g).map((t: Template) => (
                  <button key={t} type="button" role="radio" aria-checked={value.template === t} title={PAPER_PATTERNS[t].hint}
                    data-paper={t} onClick={() => set({ template: t })}
                    className="group flex flex-col items-stretch gap-1 rounded-lg border border-slate-200 p-1 text-left hover:border-slate-400 aria-checked:border-brand-500 aria-checked:ring-2 aria-checked:ring-brand-200">
                    <div className="overflow-hidden rounded-md border border-slate-100">
                      {/* Close up, so dots show; papers with a margin or column zoom out to show it. */}
                      <PaperSample paper={{ ...value, template: t }} width={120} height={64} scale={PAPER_PATTERNS[t].decor ? 0.3 : 0.6} />
                    </div>
                    <span className="truncate px-0.5 text-xs font-medium text-slate-700">{PAPER_PATTERNS[t].label}</span>
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      </fieldset>

      <div className="flex flex-wrap items-start gap-x-8 gap-y-4">
        <fieldset>
          <legend className="mb-1.5 text-sm font-medium text-slate-800">Colour</legend>
          <div role="radiogroup" aria-label="Paper colour" className="flex flex-wrap gap-2">
            {PAPER_COLOR_IDS.map((c) => (
              <button key={c} type="button" role="radio" aria-checked={value.color === c} aria-label={PAPER_COLORS[c].label} title={PAPER_COLORS[c].label}
                onClick={() => set({ color: c })}
                className="h-8 w-8 rounded-full border border-slate-300 aria-checked:ring-2 aria-checked:ring-brand-500 aria-checked:ring-offset-2"
                style={{ background: PAPER_COLORS[c].hex }} />
            ))}
          </div>
        </fieldset>
        <fieldset disabled={!patterned}>
          <legend className="mb-1.5 text-sm font-medium text-slate-800">Lines</legend>
          <div role="radiogroup" aria-label="Line weight" className="segmented">
            {LINE_WEIGHT_IDS.map((w) => (
              <button key={w} type="button" role="radio" aria-checked={value.weight === w} onClick={() => set({ weight: w })} className="disabled:opacity-50">
                {LINE_WEIGHTS[w]}
              </button>
            ))}
          </div>
        </fieldset>
      </div>

      {sizes && (
        <fieldset>
          <legend className="mb-1.5 text-sm font-medium text-slate-800">Page size</legend>
          <div role="radiogroup" aria-label="Page size" className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
            {PAGE_SIZE_IDS.map((z) => {
              const ratio = PAGE_SIZES[z].height / PAGE_WIDTH;
              return (
                <button key={z} type="button" role="radio" aria-checked={value.size === z} onClick={() => set({ size: z })}
                  className="flex items-center gap-2 rounded-lg border border-slate-200 px-2 py-1.5 text-left hover:border-slate-400 aria-checked:border-brand-500 aria-checked:bg-brand-50">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center">
                    <span className="block border border-slate-400 bg-white" style={{ width: ratio > 1 ? 32 / ratio : 32, height: ratio > 1 ? 32 : 32 * ratio }} />
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-xs font-medium text-slate-800">{PAGE_SIZES[z].label}</span>
                    <span className="block truncate text-xs text-slate-500">{PAGE_SIZES[z].hint}</span>
                  </span>
                </button>
              );
            })}
          </div>
          <p className="mt-1.5 text-xs text-slate-500">Pages are as wide as the iPad screen; the size sets their shape. Writing past the foot of a page still makes it longer.</p>
        </fieldset>
      )}
    </div>
  );
}

/** The whole first page, in its shape, for the dialogs' preview column. */
function PagePreview({ paper }: { paper: PaperChoice }) {
  return (
    <div className="flex flex-col items-center gap-2">
      <div className="max-h-[420px] overflow-hidden rounded-sm shadow-[0_1px_3px_rgb(15_23_42/0.12),0_8px_24px_-8px_rgb(15_23_42/0.2)]">
        <PaperSample paper={paper} width={240} scale={0} full />
      </div>
      <div className="w-[240px] overflow-hidden rounded-md border border-slate-200">
        <PaperSample paper={paper} width={240} height={110} scale={0.6} />
      </div>
      <p className="text-center text-xs text-slate-500">
        {PAPER_PATTERNS[paper.template].label} · {PAPER_COLORS[paper.color].label} · {PAGE_SIZES[paper.size].label}
      </p>
    </div>
  );
}

/** New notebook: its title, paper, page size and how many pages it starts with. */
export function NewNotebookDialog({ initial, onCancel, onCreate }: { initial: PaperChoice; onCancel: () => void; onCreate: (title: string, paper: PaperChoice, pages: number) => void }) {
  const [title, setTitle] = useState("");
  const [paper, setPaper] = useState(initial);
  const [pages, setPages] = useState(1);
  const n = Math.min(100, Math.max(1, Math.round(pages) || 1));
  return (
    <Dialog title="New notebook" size="max-w-4xl" onClose={onCancel} onSubmit={() => onCreate(title.trim() || "Untitled notebook", paper, n)}>
      <div className="mt-4 grid max-h-[min(72vh,760px)] gap-6 overflow-y-auto pr-1 md:grid-cols-[1fr_240px]">
        <div className="min-w-0 space-y-4">
          <div className="flex flex-wrap gap-3">
            <label className="block min-w-0 flex-1">
              <span className="mb-1 block text-sm font-medium text-slate-800">Title</span>
              <input data-autofocus value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Untitled notebook" maxLength={200} className="field" />
            </label>
            <label className="block w-28">
              <span className="mb-1 block text-sm font-medium text-slate-800">Pages</span>
              <input type="number" min={1} max={100} value={pages} onChange={(e) => setPages(e.target.valueAsNumber)} className="field" aria-describedby="new-nb-pages-hint" />
            </label>
          </div>
          <PaperPicker value={paper} onChange={setPaper} />
        </div>
        <div className="order-first md:order-none md:sticky md:top-0 md:self-start">
          <PagePreview paper={paper} />
          <p id="new-nb-pages-hint" className="mt-2 text-center text-xs text-slate-500">New pages you add later use this paper too.</p>
        </div>
      </div>
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="btn btn-secondary">Cancel</button>
        <button type="submit" className="btn btn-primary">Create notebook</button>
      </div>
    </Dialog>
  );
}

/** Whether a notebook's slides are on the left half: this page's (null: not a slide), and every slide's when they agree. */
export interface SlideHalves { page: boolean | null; all: boolean | null }

/** Changes the paper of this page or every page, and what new pages get; with `slides`, their size too. */
export function PaperDialog({ initial, pageCount, slides, onCancel, onApply }: {
  initial: PaperChoice;
  pageCount: number;
  slides?: SlideHalves;
  onCancel: () => void;
  onApply: (paper: PaperChoice, opts: { all: boolean; resize: boolean; asDefault: boolean; half?: boolean }) => void;
}) {
  const [paper, setPaper] = useState(initial);
  const [all, setAll] = useState(false);
  const [resize, setResize] = useState(false);
  const [asDefault, setAsDefault] = useState(true);
  const [picked, setPicked] = useState<boolean | null>(null);
  const offered = !!slides && (all || slides.page !== null), half = picked ?? (all ? slides?.all : slides?.page) ?? null;
  return (
    <Dialog title="Paper" size="max-w-4xl" onClose={onCancel} onSubmit={() => onApply(paper, { all, resize, asDefault, half: offered ? picked ?? undefined : undefined })}>
      <div className="mt-4 grid max-h-[min(72vh,760px)] gap-6 overflow-y-auto pr-1 md:grid-cols-[1fr_240px]">
        <div className="min-w-0 space-y-4">
          <div role="radiogroup" aria-label="Apply to" className="segmented">
            <button type="button" role="radio" aria-checked={!all} onClick={() => setAll(false)}>This page</button>
            <button type="button" role="radio" aria-checked={all} onClick={() => setAll(true)}>All {pageCount} pages</button>
          </div>
          {offered && (
            <fieldset>
              <legend className="mb-1.5 text-sm font-medium text-slate-800">Slides</legend>
              <SlideSizes half={half} paper={paper.template} onChange={setPicked} />
              <p className="mt-1.5 text-xs text-slate-500">
                {half === null ? "Some slides are on the left half and some fill the page. Pick one to make them the same."
                  : half ? "Writing on a slide shrinks with it and stays on the same words."
                  : "Writing on a slide grows with it. Notes beside a slide move under it."}
              </p>
            </fieldset>
          )}
          <PaperPicker value={paper} onChange={setPaper} />
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input type="checkbox" className="switch" checked={resize} onChange={(e) => setResize(e.target.checked)} />
              Resize {all ? "the pages" : "the page"} to {PAGE_SIZES[paper.size].label.toLowerCase()} (pages from a PDF keep their size)
            </label>
            <label className="flex items-center gap-2 text-sm text-slate-700">
              <input type="checkbox" className="switch" checked={asDefault} onChange={(e) => setAsDefault(e.target.checked)} />
              Use this paper for new pages in this notebook
            </label>
          </div>
        </div>
        <div className="order-first md:order-none md:sticky md:top-0 md:self-start">
          <PagePreview paper={paper} />
        </div>
      </div>
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="btn btn-secondary">Cancel</button>
        <button type="submit" className="btn btn-primary">Apply</button>
      </div>
    </Dialog>
  );
}
