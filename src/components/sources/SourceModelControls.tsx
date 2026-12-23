import { useState } from "react";
import type { CourseModelOption } from "@/lib/course-models";
import { Icon } from "../Icons";

export function effortName(level = "") {
  if (!level) return "Auto";
  return level === "xhigh" ? "X-high" : level[0].toUpperCase() + level.slice(1);
}

export function SourceEffort({ model, value = "", compact, choose }: {
  model: Pick<CourseModelOption, "effortOptions" | "defaultEffort">;
  value?: string;
  compact?: boolean;
  choose(level: string): void;
}) {
  const options = model.effortOptions;
  return <div role="group" aria-label="Reasoning effort">
    <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-2">
      <p className="text-sm font-medium">Reasoning effort</p>
      {model.defaultEffort && options.includes(model.defaultEffort) &&
        <span className="text-xs text-slate-600">Model default · {effortName(model.defaultEffort)}</span>}
    </div>
    {value && !options.includes(value) && <p className="mb-2 text-sm text-amber-700">{effortName(value)} is unavailable. Choose another level.</p>}
    {!options.length && !value ? <p className="text-sm text-slate-600">This model sets its own effort.</p> :
      <div className={compact ? (options.length >= 6 ? "grid grid-cols-4 gap-1" : "grid grid-cols-3 gap-1") : "flex flex-wrap gap-1.5"}>
        {["", ...options].map(level => <button key={level} type="button" aria-pressed={level === value}
          title={level ? effortName(level) + " effort" : "Use the model’s default effort"}
          onClick={() => { if (level !== value) choose(level); }}
          className={"min-h-9 flex-1 rounded-lg border px-1 text-sm font-medium " + (compact ? "min-w-0 " : "min-w-16 ") +
            (value === level ? "!border-brand-600 !bg-brand-600 !text-white" : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100")}>
          {effortName(level)}
        </button>)}
      </div>}
  </div>;
}

type Special = { id: string; name: string; detail?: string };

export function SourceModelList({ models, selected, presets = [], choose }: {
  models: CourseModelOption[];
  selected?: string;
  presets?: Special[];
  choose(id: string): void;
}) {
  const [query, search] = useState("");
  const terms = query.toLowerCase().trim().split(/\s+/);
  const filtered = models.filter(m => terms.every(term => (m.label + " " + m.id).toLowerCase().includes(term)));
  const option = (id: string, name: string, detail?: string, quota?: string) => {
    const active = id === (selected ?? "");
    return <button key={id} type="button" aria-pressed={active} value={id} onClick={() => choose(id)}
      className={"flex min-h-14 w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left " +
        (active ? "bg-brand-50 text-brand-800" : "text-slate-900 hover:bg-slate-100")}>
      <span className={"flex size-5 shrink-0 items-center justify-center rounded-full border " +
        (active ? "border-brand-600 bg-brand-600 text-white" : "border-slate-300")}>
        {active && <Icon name="tick" />}
      </span>
      <span className="min-w-0 flex-1 break-words font-medium">{name}
        {detail && <span className="block text-sm font-normal text-slate-600">{detail}</span>}
      </span>
      {quota && quota !== "No quota reading" && <span className="max-w-[40%] text-right text-xs text-slate-600">{quota}</span>}
    </button>;
  };
  return <div className="flex min-h-48 flex-1 flex-col gap-2">
    <label className="flex min-h-11 items-center gap-2 rounded-xl border border-slate-300 bg-white px-3 text-slate-600 focus-within:border-brand-500">
      <Icon name="search" className="shrink-0" />
      <input aria-label="Search models or accounts" type="search" autoComplete="off" placeholder="Search models or accounts"
        className="min-w-0 flex-1 bg-transparent text-base text-slate-900 outline-none"
        value={query} onChange={e => search(e.target.value)} onKeyDown={e => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (filtered.length) choose(filtered[0].id);
          }
        }} />
    </label>
    <div key={query} className="min-h-0 space-y-1 overflow-y-auto overscroll-contain" role="group" aria-label="Model choices">
      {!query.trim() && presets.map(p => option(p.id, p.name, p.detail))}
      {filtered.map(m => option(m.id, m.name, m.account, m.quota))}
      {!filtered.length && <p className="p-4 text-center text-sm text-slate-600">{query ? "No matching models or accounts." : "No other models available."}</p>}
    </div>
  </div>;
}
