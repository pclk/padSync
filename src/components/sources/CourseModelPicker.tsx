import { useEffect, useState } from "react";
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
import { effortName, SourceEffort, SourceModelList } from "./SourceModelControls";

type Target = "base" | Role | "fallbacks";
type Options = CourseModelOption[];
const row = "flex flex-wrap items-center justify-between gap-2";
const link = "min-h-9 text-sm font-medium text-brand-700 hover:underline";

// Settings edits the shared pipeline directly. A course only changes it on explicit opt-in.
export function CourseModelPicker({ courseId, code, panel = false, running = false }: {
  courseId?: string; code?: string; panel?: boolean; running?: boolean;
}) {
  const [models, setModels] = useState<Options>();
  const [draft, edit] = useState<CourseModels>();
  const [target, show] = useState<Target>("base");
  const [asDefault, setDefault] = useState(false);
  const [error, fail] = useState("");
  const [busy, pending] = useState(false);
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
  const summary = models ? modelSummary(config, models) : "Loading models…";
  const count = Object.keys(config.roles).length;
  const model = count === roles.length ? undefined : models?.find(m => m.id === config.base.model);
  const commit = async (selection: CourseModels | "pipeline", saveDefault = false) => {
    if (busy || !models) return;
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
  const open = (next: Target) => {
    // A course can stay open across several bridge catalog refreshes.
    void processingCatalog().then(catalog => setModels(liveModels(catalog)));
    fail("");
    setDefault(false);
    show(next);
    edit(config);
  };
  const title = (courseId ? "Course model" : "Pipeline default") + " · " + summary;
  const scope = inherited ? "Pipeline default" : "This course";
  return <>
    {panel ? <fieldset disabled={busy || !models} className="min-w-0 basis-full space-y-2 rounded-xl bg-slate-50 p-3 text-slate-900">
      <div className={row}>
        <span className="text-sm font-medium">{running ? "Model for new runs" : "Course model"}</span>
        <span className="text-xs text-slate-600">{scope}</span>
      </div>
      <button type="button" aria-label={title} aria-haspopup="dialog" onClick={() => open("base")}
        className="card flex min-h-16 w-full items-center gap-3 p-3 text-left hover:border-brand-500">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-brand-100 text-lg text-brand-700"><Icon name="sparkles" /></span>
        <span className="min-w-0 flex-1 break-words text-base font-medium">{model?.name ?? summary}
          <span className="block text-sm font-normal text-slate-600">{count === roles.length ? "Every task has its own model" : model?.account ?? "Choose a model and effort"}</span>
        </span>
        <Icon name="chevronRight" className="shrink-0 text-brand-700" />
      </button>
      {model && <SourceEffort compact model={model} value={config.base.effort}
        choose={effort => void commit({ ...config, base: { ...config.base, effort: effort || undefined } })} />}
      <button type="button" className={link + " flex w-full flex-wrap items-center gap-2"} onClick={() => open("planner")}>
        <span className="mr-auto">Model &amp; effort by task</span>
        {!!count && <span className="text-xs">{count} custom</span>}<Icon name="chevronRight" />
      </button>
    </fieldset> : <button type="button" aria-label={title} aria-haspopup="dialog"
      title={courseId ? scope : "Choose models"} disabled={busy || !models}
      className="btn btn-secondary min-w-0 max-w-full" onClick={() => open("base")}>
      <Icon name="sparkles" /><span className="truncate">{summary}{model && " · " + effortName(config.base.effort)}</span><Icon name="chevronRight" />
    </button>}
    {error && !draft && <span role="alert" className="text-sm text-rose-700">{error}</span>}
    {draft && models && createPortal(<Dialog title={courseId ? "Course models" : "Pipeline default"}
      size="flex max-h-[94dvh] h-[42rem] max-w-4xl flex-col overflow-y-auto"
      onClose={() => !busy && edit(undefined)} onSubmit={() => void commit(draft, asDefault)}>
      <fieldset disabled={busy} className="mt-2 flex min-h-0 min-w-0 flex-1 flex-col text-slate-900">
        <div className="flex flex-wrap items-center gap-x-4 border-b border-slate-200 pb-2">
          <span className="mr-auto text-sm text-slate-600">{courseId ? code + " · " + scope : "Shared by courses using this default"}</span>
          {courseId && !inherited && <button type="button" className={link} title={modelSummary(pipeline, models)}
            onClick={() => void commit("pipeline")}>Use pipeline default</button>}
          <button type="button" className={link} onClick={() => { edit(automaticModels); show("base"); }}>Restore automatic</button>
        </div>
        <ModelEditor models={models} draft={draft} edit={edit} target={target} show={show} />
        {error && <p role="alert" className="mb-2 text-sm text-rose-700">{error}</p>}
        <div className={row + " border-t border-slate-200 pt-3"}>
          {courseId && <div className="space-y-1">
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={asDefault} onChange={e => setDefault(e.target.checked)} />Save as pipeline default</label>
            <p className="text-xs text-slate-600">{asDefault ? "Also updates courses using the pipeline default." : "New runs in " + code + " only."}</p>
          </div>}
          <div className="ml-auto flex gap-2">
            <button type="button" className="btn btn-secondary" onClick={() => edit(undefined)}>Cancel</button>
            <button type="submit" className="btn btn-primary">Save changes</button>
          </div>
        </div>
      </fieldset>
    </Dialog>, document.body)}
  </>;
}

function ModelEditor({ models, draft, edit, target, show }: {
  models: Options; draft: CourseModels; edit(next: CourseModels): void; target: Target; show(target: Target): void;
}) {
  const inherited = roles.filter(r => !draft.roles[r]);
  const category = (id: Target, name: string, detail: string, custom = false) => (
    <button type="button" key={id} aria-pressed={id === target} data-autofocus={id === target || undefined} onClick={() => show(id)}
      className={"min-h-14 w-44 shrink-0 rounded-xl px-3 py-2 text-left md:w-full " +
        (id === target ? "bg-brand-100 text-brand-800" : "hover:bg-slate-100")}>
      <span className="flex items-center gap-1.5 text-sm font-medium">{name}
        {custom && <span aria-label="Custom"><Icon name="pin" className="text-brand-700" /></span>}
      </span>
      <span className="block truncate text-xs text-slate-600">{detail}</span>
    </button>
  );
  const describe = (role?: Role) => {
    const choice = (role && draft.roles[role]) ?? draft.base;
    if (!choice.model && !role) return "Automatic";
    const name = choice.model ? models.find(m => m.id === choice.model)?.name : role && roleDefaults[role].name;
    return (name ?? "Unavailable") + " · " + effortName(choice.effort ?? (!choice.model && role ? roleDefaults[role].effort : ""));
  };
  const course = target === "base" || target === "fallbacks";
  const count = draft.fallbacks.length;
  return <div className="flex min-h-0 flex-1 flex-col overflow-auto md:flex-row">
    <div className="flex shrink-0 gap-1 overflow-auto bg-slate-50 p-2 md:w-64 md:flex-col" role="group" aria-label="Model settings">
      {category("base", "Course default", describe())}
      <h3 className="hidden px-3 pt-2 text-sm font-medium text-slate-600 md:block">By task</h3>
      {roles.map(role => category(role, taskLabels[role], describe(role), !!draft.roles[role]))}
      <hr className="my-1 hidden border-slate-200 md:block" />
      {category("fallbacks", "Course fallbacks", count + " configured")}
    </div>
    <div className="flex min-h-80 min-w-0 flex-1 flex-col gap-3 py-4 md:pl-5">
      {course && <div className={row}>
        <h3 className="font-semibold">Course default</h3>
        <div className="segmented">
          <button type="button" aria-pressed={target === "base"} onClick={() => show("base")}>Primary</button>
          <button type="button" aria-pressed={target === "fallbacks"} onClick={() => show("fallbacks")}>
            {count ? `Fallbacks (${count})` : "Fallbacks"}
          </button>
        </div>
      </div>}
      {target === "fallbacks" ? <Backups models={models} draft={draft} edit={edit} /> :
        <ChoiceEditor key={target} models={models} draft={draft} role={target === "base" ? undefined : target} inherited={inherited} edit={edit} />}
    </div>
  </div>;
}

function ChoiceEditor({ models, draft, edit, role, inherited }: {
  models: Options; draft: CourseModels; edit(next: CourseModels): void; role?: Role; inherited: Role[];
}) {
  const [backup, switchBackup] = useState(false);
  const custom = role && draft.roles[role];
  const choice = custom ?? draft.base;
  const primary = choice.model ? models.find(m => m.id === choice.model) : role && defaultModel(role, models);
  const maths = role ? role === "maths" : inherited.includes("maths");
  const options = models.filter(m => (!maths || !m.id.startsWith("antigravity:")) && (!backup || m.id !== primary?.id));
  const id = backup ? choice.fallback : choice.model;
  const model = backup ? models.find(m => m.id === id) : primary;
  const value = backup ? choice.fallbackEffort : choice.effort ?? (!id && role ? roleDefaults[role].effort : "");
  const update = (next: RoleSetting) => {
    if (role) edit({ ...draft, roles: { ...draft.roles, [role]: next } });
    else edit({ ...draft, base: next, fallbacks: draft.fallbacks.filter(f => f.model !== next.model) });
  };
  const choose = (model: string) => {
    if (backup) {
      if (model !== (choice.fallback ?? "")) update({ ...choice, fallback: model || undefined, fallbackEffort: undefined });
      return;
    }
    const next = { ...choice };
    if (model !== (choice.model ?? "")) { next.model = model || undefined; next.effort = undefined; }
    if (next.fallback && next.fallback === (model || (role && defaultModel(role, models)?.id))) {
      delete next.fallback;
      delete next.fallbackEffort;
    }
    update(next);
  };
  return <>
    <div className={row}>
      {role ? <h3 className="font-semibold">{taskLabels[role]}</h3> :
        <p className="text-sm text-slate-600">{inherited.length === roles.length ? "Applies to every task." :
          `Applies to ${inherited.length} of ${roles.length} tasks. Pinned tasks keep their settings.`}</p>}
      {!role && inherited.length !== roles.length && !draft.base.model?.startsWith("antigravity:") &&
        <button type="button" className={link} title="Remove task overrides and their fallbacks from this draft"
          onClick={() => edit({ ...draft, roles: {} })}>Use for all tasks</button>}
      {role && custom && <button type="button" className={link} onClick={() => {
        const next = { ...draft.roles };
        delete next[role];
        switchBackup(false);
        edit({ ...draft, roles: next });
      }}>Use course default</button>}
    </div>
    {role && <div className="flex flex-wrap items-center gap-2">
      <div className="segmented">
        <button type="button" aria-pressed={!backup} onClick={() => switchBackup(false)}>Primary</button>
        <button type="button" aria-pressed={backup} onClick={() => switchBackup(true)}>Fallback</button>
      </div>
      {!custom && <span className="text-xs text-slate-600">Follows course default</span>}
    </div>}
    {model ? <SourceEffort model={model} value={value} choose={level => update({ ...choice, [backup ? "fallbackEffort" : "effort"]: level })} /> :
      id ? <p className="break-words text-sm text-amber-700">Unavailable · {id}</p> :
      !backup && <p className="text-sm text-slate-600">{role ?
        roleDefaults[role].name + " · " + effortName(value) + " effort. Choose an available model to adjust effort." :
        "Automatic sets effort by task. Choose a model below to set one effort level."}</p>}
    <SourceModelList key={String(backup)} models={options} selected={id} choose={choose}
      presets={[backup ? { id: "", name: "No task fallback", detail: "Use course fallbacks" } :
        { id: "", name: "Automatic", detail: role ? roleDefaults[role].name : "Choose a model for each task" }]} />
    {maths && models.some(m => m.id.startsWith("antigravity:")) &&
      <p className="text-xs text-slate-600">Only image-capable models can transcribe maths.</p>}
  </>;
}

function Backups({ models, draft, edit }: {
  models: Options; draft: CourseModels; edit(next: CourseModels): void;
}) {
  const [adding, add] = useState(false);
  const setBackups = (fallbacks: RoleSetting[]) => edit({ ...draft, fallbacks });
  return <>
    <div className={row}>
      <p className="text-sm text-slate-600">All tasks try these in order after any task fallback.</p>
      <button type="button" className="btn btn-secondary" onClick={() => add(!adding)}>{adding ? "Cancel add" : "Add fallback"}</button>
    </div>
    {adding ? <SourceModelList models={models.filter(m => m.id !== draft.base.model && !draft.fallbacks.some(f => f.model === m.id))}
      choose={model => { setBackups([...draft.fallbacks, { model }]); add(false); }} /> : <>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
        {draft.fallbacks.map((f, i, list) => {
          const model = models.find(m => m.id === f.model);
          const move = (to: number) => {
            const next = [...list]; next.splice(i, 1); next.splice(to, 0, f); setBackups(next);
          };
          return <div key={f.model} className="space-y-1 border-b border-slate-200 pb-3">
            <div className={row}>
              <span className="mr-auto break-words text-sm font-medium">{i + 1}. {model?.label ?? f.model}</span>
              <button type="button" className="btn btn-ghost" disabled={!i} aria-label="Move up" onClick={() => move(i - 1)}><Icon name="arrowUp" /></button>
              <button type="button" className="btn btn-ghost" disabled={i + 1 === list.length} aria-label="Move down" onClick={() => move(i + 1)}><Icon name="arrowDown" /></button>
              <button type="button" className="btn btn-ghost" onClick={() => setBackups(list.filter(b => b !== f))}>Remove</button>
            </div>
            {model && <SourceEffort model={model} value={f.effort} choose={effort => setBackups(list.map(b => b === f ? { ...b, effort } : b))} />}
          </div>;
        })}
      </div>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={draft.escalate} onChange={e => edit({ ...draft, escalate: e.target.checked })} />Ask the planner to resolve disputed maths or retry failed quotations</label>
    </>}
  </>;
}
