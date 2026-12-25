import { useState, type ReactNode } from "react";
import { activitiesOnly, type RunOutputs } from "../../../bridge/course-workflow";
import type { SourceEntity } from "@/lib/types";
import { checklistFiles } from "@/lib/source-plan";
import { sourceStatus } from "@/lib/supplementary";
import type { SourceReview } from "./SourceInspection";
import { Icon } from "../Icons";

const states = [
  ["new", "New files"],
  ["changed", "Changed files"],
  ["failed", "Retry failed files"],
  ["processed", "Read again"],
] as const;

function Check({ value, label, toggle, disabled, children }: {
  value: boolean | "mixed";
  label: string;
  toggle(on: boolean): void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 hover:bg-brand-50 has-disabled:cursor-default has-disabled:opacity-55">
      <input type="checkbox" aria-label={label} className="size-4 shrink-0 accent-brand-600" checked={value === true}
        ref={el => { if (el) el.indeterminate = value === "mixed"; }} disabled={disabled} onChange={e => toggle(e.target.checked)} />
      <span className="min-w-0 flex-1">{children}</span>
    </label>
  );
}

export function RunChecklist({ review, sources, outputs, change, pick, savedLesson, children }: {
  review: SourceReview;
  sources: SourceEntity[];
  outputs: RunOutputs;
  change(value: RunOutputs): void;
  pick(ids: Set<string> | undefined): void;
  savedLesson: ReactNode;
  children: ReactNode;
}) {
  const [open, expand] = useState<string[]>([]);
  const selected = new Set(review.files.map(s => s.id));
  const byId = new Map(sources.map(s => [s.id, s]));
  const options = checklistFiles(sources, review.plan, review.course, review.processing.excludeBookPdfs)
    .flatMap(row => {
      const item = byId.get(row.id)!;
      if ((row.reason && !selected.has(row.id)) || sourceStatus(item.data) === "supplementary") return [];
      return [{ ...row, name: item.data.name, path: item.data.path, state: item.data.state }];
    });
  const toggle = (ids: string[], on: boolean) => {
    const next = new Set(selected);
    for (const id of ids) { if (on) next.add(id); else next.delete(id); }
    pick(next);
  };
  const standalone = activitiesOnly(outputs);
  function output(key: keyof RunOutputs, title: string, hint: string) {
    return (
      <Check label={title} value={outputs[key]}
        toggle={on => change({ ...outputs, [key]: on })}>
        <span className="block font-medium">{title}</span>
        <span className="block text-xs leading-5 text-slate-500">{hint}</span>
      </Check>
    );
  }

  return (
    <section className="space-y-3 border-b border-slate-200 p-4 text-sm text-slate-900" aria-label="Next run">
      <div className="flex items-center gap-3">
        <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-brand-50 text-brand-700">
          <Icon name="check" />
        </span>
        <div className="min-w-0">
          <h2 id="pipeline" className="text-lg font-semibold tracking-tight">Next run</h2>
          <div className="text-xs text-slate-500">{standalone ? "From a saved Lesson" : review.label + " · " + review.preset}</div>
        </div>
      </div>
      {standalone ? savedLesson : <>
        <div className="flex items-center gap-2">
          <h3 className="font-semibold">Files to read</h3>
          <span className="rounded-full bg-brand-50 px-2 py-0.5 text-xs font-medium tabular-nums text-brand-700" aria-live="polite">
            {selected.size}
          </span>
          <button className="ml-auto text-xs font-medium text-brand-700 hover:underline"
            disabled={!selected.size && !options.some(s => s.state !== "processed")}
            onClick={() => pick(selected.size ? new Set() : undefined)}>
            {selected.size ? "Clear" : "Select pending"}
          </button>
        </div>
        {!!options.length ? (
          <div className="rounded-xl border border-slate-100 bg-slate-50 p-1">
            {states.map(([state, title]) => {
              const files = options.filter(s => s.state === state);
              if (!files.length) return null;
              const count = files.filter(s => selected.has(s.id)).length;
              const expanded = open.includes(state);
              return (
                <div key={state}>
                  <div className="flex items-center gap-1">
                    <Check label={title} value={!count ? false : count === files.length ? true : "mixed"}
                      toggle={on => toggle(files.map(s => s.id), on)}>
                      <span className="font-medium">{title}</span>
                    </Check>
                    <button className="flex items-center gap-1.5 rounded-md px-2 py-2 text-xs tabular-nums text-slate-600 hover:bg-white"
                      aria-label={`${expanded ? "Hide" : "Show"} ${title}`} aria-expanded={expanded}
                      onClick={() => expand(expanded ? open.filter(s => s !== state) : [...open, state])}>
                      {count} / {files.length}<Icon name={expanded ? "chevronUp" : "chevronDown"} />
                    </button>
                  </div>
                  {expanded && (
                    <div className="ml-4 max-h-44 overflow-auto border-l border-slate-200 pl-1">
                      {files.map(file =>
                        <Check key={file.id} label={file.path} value={selected.has(file.id)} toggle={on => toggle([file.id], on)}>
                          <span className="block truncate text-xs" title={file.path}>{file.name}</span>
                          {file.pages && <span className="text-xs text-slate-500">Pages {file.pages}</span>}
                        </Check>)}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : <p className="text-xs text-slate-500">No eligible files. Check the week selection or scan the folder.</p>}
      </>}
      <h3 className="pt-1 font-semibold">What to update</h3>
      <div className="-mx-2">
        {output("overview", "Overview", "Key ideas and recall questions")}
        <Check label="Lesson" value={outputs.lesson === outputs.practice ? outputs.lesson : "mixed"}
          toggle={on => change({ ...outputs, lesson: on, practice: on })}>
          <span className="font-medium">Lesson</span>
        </Check>
        <div className="ml-4 border-l border-slate-200 pl-1">
          {output("lesson", "Notebooks", review.processing.commentary ? "Explanations and worked examples" : "Cited passages from your files")}
          {output("practice", "Activities", "Coding exercises and interactive practice")}
        </div>
      </div>
      {!outputs.lesson && !outputs.overview && !outputs.practice && <p role="alert" className="text-xs text-amber-800">Choose what to update.</p>}
      {children}
    </section>
  );
}
