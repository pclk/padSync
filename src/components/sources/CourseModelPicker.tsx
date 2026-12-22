import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { defaultModel, roleDefaults, roles, type Role, type RoleSetting } from "../../../bridge/course-workflow";
import { courseKeys, courseModels, editCourseModels, useCourseValue } from "@/lib/course-jobs";
import {
  automaticModels, modelSummary, pipelineModels, refreshPipelineModels, savePipelineModels, taskLabels,
  validateModels, type CourseModels, type CourseModelOption, type CourseSelection,
} from "@/lib/course-models";
import { liveModels, processingCatalog } from "@/lib/mac-processing";
import { Dialog } from "../Dialog";
import { Icon } from "../Icons";

const field = "field min-w-0 max-w-full text-sm";
const link = "font-medium text-brand-700 hover:underline";
const row = "flex flex-wrap items-center justify-between gap-2";
const group = "rounded-xl border border-slate-200 bg-slate-50 p-3";
type Options = CourseModelOption[];

// With no course this same editor manages the signed-in pipeline default in Settings.
export function CourseModelPicker({ courseId, code }: { courseId?: string; code?: string }) {
  const [models, setModels] = useState<Options>([]);
  const [draft, edit] = useState<CourseModels>();
  const [asDefault, setDefault] = useState(false);
  const [error, fail] = useState("");
  const [busy, pending] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [all, showAll] = useState(false);
  useCourseValue<CourseSelection>(courseKeys(courseId ?? "").models, null);
  useEffect(() => {
    let active = true;
    void Promise.all([processingCatalog(), refreshPipelineModels()]).then(([catalog]) => {
      if (active) setModels(liveModels(catalog));
    });
    return () => { active = false; };
  }, [courseId]);
  const pipeline = pipelineModels();
  const { config, inherited } = courseId ? courseModels(courseId) : { config: pipeline, inherited: false };
  const summary = modelSummary(config, models);
  const commit = async (selection: CourseModels | "pipeline", saveDefault = false) => {
    menu.current?.hidePopover();
    pending(true);
    fail("");
    try {
      if (courseId) await editCourseModels(courseId, { selection, saveDefault }, models);
      else if (selection !== "pipeline") {
        validateModels(selection, models);
        await savePipelineModels(selection);
      }
      edit(undefined);
    } catch (e) { fail((e as Error).message); }
    finally { pending(false); }
  };
  const open = () => {
    const box = trigger.current!.getBoundingClientRect();
    const panel = menu.current!;
    showAll(false);
    panel.style.left = Math.max(8, Math.min(box.left, window.innerWidth - 336)) + "px";
    const above = box.bottom > window.innerHeight / 2;
    panel.style.top = above ? "auto" : box.bottom + 6 + "px";
    panel.style.bottom = above ? window.innerHeight - box.top + 6 + "px" : "auto";
    panel.style.maxHeight = Math.max(100, (above ? box.top : window.innerHeight - box.bottom) - 16) + "px";
    panel.showPopover();
    panel.querySelector("button")?.focus();
  };
  const item = (active = false) => "flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm " +
    (active ? "bg-brand-100 font-medium text-brand-800" : "hover:bg-slate-100");
  const single = models.filter(m => !m.id.startsWith("antigravity:"));
  const plain = !Object.keys(config.roles).length;
  return <>
    <button ref={trigger} type="button" aria-label={(courseId ? "Course model" : "Pipeline default") + " · " + summary}
      title={inherited ? "Using pipeline default" : "Choose models"} disabled={busy}
      className="btn btn-secondary btn-sm max-w-full" onClick={open}>
      <Icon name="sparkles" /><span className="truncate">{summary}</span><Icon name="chevronDown" />
    </button>
    {error && !draft && <span role="alert" className="text-xs text-rose-700">{error}</span>}
    {createPortal(<div ref={menu} popover="auto" aria-label="Choose models"
      className="card fixed m-0 w-[min(20rem,calc(100vw-16px))] overflow-y-auto p-1.5 text-slate-800 shadow-lift">
      {courseId && <button className={item(inherited)} onClick={() => void commit("pipeline")}>
        Use pipeline default <span className="ml-auto truncate text-xs">{modelSummary(pipeline, models)}</span>
      </button>}
      <button className={item(!inherited && plain && !config.base.model)} onClick={() => void commit(automaticModels)}>
        <Icon name="sparkles" /><span>Automatic<span className="block text-xs text-slate-600">Use a different model for each task</span></span>
      </button>
      <p className="mx-2 mt-1 border-t border-slate-200 px-1 pt-2 pb-1 text-xs font-medium text-slate-500">One model for all tasks</p>
      {single.filter((m, i) => all || i < 4 || m.id === config.base.model).map(m => (
        <button key={m.id} className={item(!inherited && plain && m.id === config.base.model)}
          onClick={() => void commit({ ...automaticModels, base: { model: m.id } })}>
          <span>{m.name}</span><span className="ml-auto text-xs text-slate-600">{m.account}</span>
        </button>
      ))}
      {!all && single.length > 4 && <button className={item()} onClick={() => showAll(true)}>All models <Icon name="chevronDown" /></button>}
      <div className="mt-1 border-t border-slate-200 pt-1">
        {courseId && !inherited && <button className={item()} onClick={() => void commit(config, true)}>Save as pipeline default</button>}
        <button className={item()} onClick={() => {
          menu.current?.hidePopover();
          trigger.current?.focus();
          fail(""); setDefault(false); edit(config);
        }}><Icon name="settings" />Customize by task…</button>
      </div>
    </div>, document.body)}
    {draft && createPortal(<Dialog title={courseId ? "Course models" : "Pipeline default"} size="max-w-xl"
      onClose={() => !busy && edit(undefined)} onSubmit={() => void commit(draft, asDefault)}>
      <div className="mt-4 max-h-[60dvh] space-y-4 overflow-y-auto text-sm text-slate-800">
        <ModelEditor models={models} draft={draft} edit={edit} />
      </div>
      {error && <p role="alert" className="mt-2 text-sm text-rose-700">{error}</p>}
      <div className={row + " mt-4 border-t border-slate-200 pt-4"}>
        <div className="text-sm">
          {courseId && <label className="flex items-center gap-2"><input type="checkbox" checked={asDefault} onChange={e => setDefault(e.target.checked)} />Save as pipeline default</label>}
          <p className="text-xs text-slate-500">{asDefault || !courseId ? "Applies to courses using the pipeline default." : "New runs in " + code + " only."}</p>
        </div>
        <div className="flex gap-2">
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => edit(undefined)}>Cancel</button>
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>Save changes</button>
        </div>
      </div>
    </Dialog>, document.body)}
  </>;
}

function ModelEditor({ models, draft, edit }: { models: Options; draft: CourseModels; edit(next: CourseModels): void }) {
  const inherited = roles.filter(r => !draft.roles[r]);
  const exceptions = roles.filter(r => draft.roles[r]);
  const roleChange = (role: Role, value?: RoleSetting) => {
    const next = { ...draft.roles };
    if (value) next[role] = value;
    else delete next[role];
    edit({ ...draft, roles: next });
  };
  const picker = (title: string, id: string | undefined, change: (next: string) => void, empty: string, maths = false) => (
    <select aria-label={title} value={id ?? ""} className={field + " w-56"} onChange={e => change(e.target.value)}>
      <option value="">{empty}</option>
      {id && !models.some(m => m.id === id) && <option value={id}>Unavailable · {id}</option>}
      {models.filter(m => !maths || !m.id.startsWith("antigravity:")).map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
    </select>
  );
  const effort = (title: string, choice: RoleSetting, change: (next: RoleSetting) => void, role?: Role, backup = false) => {
    const id = backup ? choice.fallback : choice.model;
    const model = id ? models.find(m => m.id === id) : role && !backup ? defaultModel(role, models) : undefined;
    const value = (backup ? choice.fallbackEffort : choice.effort) ?? (role && !backup && !id ? roleDefaults[role].effort : "");
    return <select className={field} aria-label={title + " effort"} disabled={!model?.effortOptions.length} value={value}
      onChange={e => change({ ...choice, [backup ? "fallbackEffort" : "effort"]: e.target.value })}>
      <option value="">Auto effort</option>
      {value && !model?.effortOptions.includes(value) && <option value={value}>{value}</option>}
      {model?.effortOptions.map(v => <option key={v} value={v}>{v}</option>)}
    </select>;
  };
  const setBackups = (fallbacks: RoleSetting[]) => edit({ ...draft, fallbacks });
  const primary = models.find(m => m.id === draft.base.model);
  return <>
    <div className={row + " " + group}>
      <div className="min-w-40 flex-1"><h3 className="font-semibold">Course default</h3>
        <p className="text-xs text-slate-600">{inherited.map(r => taskLabels[r]).join(", ") || "All tasks have exceptions"}</p></div>
      {picker("Course default", draft.base.model, model => edit({ ...draft, base: model ? { model } : {} }), "Automatic", inherited.includes("maths"))}
    </div>
    <div className={row}>
      <h3 className="font-semibold">Exceptions</h3>
      <select aria-label="Add exception" className={field + " text-brand-700"} disabled={!inherited.length} value=""
        onChange={e => roleChange(e.target.value as Role, {})}>
        <option value="" disabled>＋ Add exception</option>
        {inherited.map(role => <option key={role} value={role}>{taskLabels[role]}</option>)}
      </select>
    </div>
    {exceptions.length ? <div className={group + " space-y-3"}>
      {exceptions.map(role => <div key={role} className={row}>
        <span className="mr-auto">{taskLabels[role]}</span>
        {picker(taskLabels[role] + " model", draft.roles[role]?.model,
          model => roleChange(role, { ...draft.roles[role], model, effort: undefined }),
          "Automatic · " + roleDefaults[role].name, role === "maths")}
        <button type="button" aria-label={"Remove " + taskLabels[role]} onClick={() => roleChange(role)} className="btn btn-ghost btn-sm"><Icon name="x" /></button>
      </div>)}
    </div> : <p className="text-xs text-slate-600">Add a task to use a different model for it.</p>}
    <details className="space-y-3">
      <summary className="cursor-pointer">Advanced <span className="float-right text-xs text-slate-500">Accounts, effort and fallback models</span></summary>
      {primary ? <div className={row}><span>{primary.account} · {primary.quota}</span>
        {effort("Course default", draft.base, base => edit({ ...draft, base }))}</div>
        : inherited.map(r => <div className={row} key={r}>{taskLabels[r]}<span>{roleDefaults[r].name}</span></div>)}
      {exceptions.map(role => {
        const choice = draft.roles[role]!;
        const set = (next: RoleSetting) => roleChange(role, next);
        const title = taskLabels[role];
        return <div className={group + " space-y-2"} key={role}>
          <div className={row}>{title}{effort(title, choice, set, role)}</div>
          <div className={row}>{picker(title + " fallback", choice.fallback, fallback => set({ ...choice, fallback, fallbackEffort: undefined }), "No task fallback", role === "maths")}
            {effort(title + " fallback", choice, set, role, true)}</div>
        </div>;
      })}
      <div className={row}>Course fallbacks
        <select aria-label="Add fallback" className={field + " w-56"} value="" onChange={e => setBackups([...draft.fallbacks, { model: e.target.value }])}>
          <option value="" disabled>Add fallback…</option>
          {models.map(m => <option key={m.id} value={m.id} disabled={m.id === draft.base.model || draft.fallbacks.some(b => b.model === m.id)}>{m.label}</option>)}
        </select>
      </div>
      {draft.fallbacks.map((f, i, list) => <div className={row} key={f.model}>
        <span className="mr-auto">{models.find(m => m.id === f.model)?.label ?? "Unavailable"}</span>
        {effort("Fallback " + (i + 1), f, next => setBackups(list.map(b => b === f ? next : b)))}
        <button type="button" className={link} disabled={!i} aria-label="Move up" onClick={() => {
          const next = [...list]; next.splice(i, 1); next.splice(i - 1, 0, f); setBackups(next);
        }}>↑</button>
        <button type="button" className={link} onClick={() => setBackups(list.filter(b => b !== f))}>Remove</button>
      </div>)}
      <label className="flex items-center gap-2"><input type="checkbox" checked={draft.escalate} onChange={e => edit({ ...draft, escalate: e.target.checked })} />Ask the planner to resolve disputed maths or retry failed quotations</label>
    </details>
    <button type="button" className={link} onClick={() => edit(automaticModels)}>Restore automatic</button>
  </>;
}
