import { useState } from "react";
import { createPortal } from "react-dom";
import type { RecoveryStatus, RunRouting } from "../../../bridge/live-routing";
import { liveModels } from "@/lib/mac-processing";
import type { Controls } from "@/lib/pipeline-workspace";
import { Dialog } from "../Dialog";

type Models = ReturnType<typeof liveModels>;

export function RunRecovery({ control, status, models, reload, update, close }: {
  control: Controls;
  status?: RecoveryStatus;
  models: Models;
  reload(): Promise<void>;
  update(change: Partial<Controls>): Promise<void>;
  close(): void;
}) {
  const [route, set] = useState<RunRouting>((control.routing === undefined ? status?.applied : control.routing) ?? {});
  const [retryFailed, retryFiles] = useState(control.retryFailed ?? false);
  const [error, fail] = useState("");
  const [busy, working] = useState(false);
  const find = (id?: string) => models.find(m => m.id === id);
  const primary = find(route.primary);
  const backups = route.fallbacks ?? [];
  const missing = (route.primary && !primary) ||
    (route.mechanical && !["auto", "primary"].includes(route.mechanical) && !find(route.mechanical)) ||
    backups.some(id => !find(id));
  const perform = async (work: () => Promise<void>) => {
    working(true);
    fail("");
    try { await work(); }
    catch (e) { fail((e as Error).message); }
    finally { working(false); }
  };
  const submit = (patch: Partial<Controls> = {}) => {
    if (busy || (missing && patch.routing !== null)) return;
    void perform(async () => {
      await update({ routing: route, ...(status?.reading && status.failedCount ? { retryFailed } : {}), ...patch });
      close();
    });
  };
  const options = models.map(m => <option key={m.id} value={m.id}>{m.label}</option>);
  return createPortal(
    <Dialog title="Models & recovery" onClose={() => { if (!busy) close(); }} onSubmit={() => submit()} size="max-w-xl max-h-[94dvh] overflow-y-auto">
      <fieldset disabled={busy} className="mt-3 space-y-3 text-sm">
        <div className="rounded-lg bg-slate-50 p-3">
          {status?.limit && <p className="font-medium text-amber-800">Run {status.limit} limit reached. Change it in Controls to allow more calls.</p>}
          {status?.reason && <p className="mb-1 font-medium text-amber-800">{status.reason} · {status.task}</p>}
          {control.paused && <p>Manually paused. Apply keeps it paused. Apply &amp; resume and Retry now lift the pause.</p>}
          {status?.primary ? <p>Pipeline · {status.primary}</p> : <p>Waiting for the bridge to report its active models.</p>}
          {!!status?.mechanical?.length && <p>OCR & extraction · {status.mechanical.join(", ")}</p>}
          {!!status?.fallbacks?.length && <p>Fallback order · {status.fallbacks.join(" → ")}</p>}
          <p className="mt-1 text-slate-600">Changes affect waiting and future calls in this run. Current calls finish on their existing model. Completed work stays in place.</p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm float-right" onClick={() => void perform(reload)}>Reload models</button>
        <label className="block">Pipeline model
          <select aria-label="Pipeline model" className="field mt-1 w-full" value={route.primary ?? ""} onChange={e =>
            set(e.target.value ? { primary: e.target.value, mechanical: "primary", fallbacks: [], separateReview: false } : {})}>
            <option value="">Original pipeline model</option>
            {options}
          </select>
        </label>
        {primary && <>
          <p className="text-xs text-slate-600">Changing the pipeline model resets OCR to the same model and clears fallbacks. Add logins below in the order you want to use them.</p>
          <p className="text-xs text-slate-600">{primary.quota}</p>
          <label className="block">Effort
            <select className="field ml-3" value={route.effort ?? ""} onChange={e => set({ ...route, effort: e.target.value || undefined })}>
              <option value="">Model default</option>
              {primary.effortOptions.map(e => <option key={e}>{e}</option>)}
            </select>
          </label>
        </>}
        <label className="block">OCR & extraction
          <select className="field mt-1 w-full" value={route.mechanical ?? ""} onChange={e => set({ ...route, mechanical: e.target.value || undefined })}>
            <option value="">Original setting</option>
            <option value="primary">Same as pipeline model</option>
            <option value="auto">Auto (Sonnet for Opus)</option>
            {options}
          </select>
        </label>
        {find(route.mechanical) && <p className="text-xs text-slate-600">{find(route.mechanical)?.quota}</p>}
        {route.primary?.startsWith("antigravity:") && <p className="text-amber-800">Choose a Claude or Codex model for image calls, either for OCR or as a fallback.</p>}
        <label className="block">
          <input type="checkbox" checked={!route.fallbacks} onChange={e => set({ ...route, fallbacks: e.target.checked ? undefined : [] })} /> Keep the run’s original fallback list
        </label>
        {route.fallbacks && <>
          {backups.map((id, i) => (
            <div key={id} className="flex items-center gap-2">
              <span className="mr-auto">{i + 1}. {find(id)?.label ?? id}</span>
              <button type="button" className="btn btn-ghost btn-sm" disabled={!i} onClick={() => {
                const list = [...backups];
                [list[i], list[i - 1]] = [list[i - 1], list[i]];
                set({ ...route, fallbacks: list });
              }}>Move up</button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => set({ ...route, fallbacks: backups.filter(s => s !== id) })}>Remove</button>
            </div>
          ))}
          <select aria-label="Add fallback" className="field w-full" value="" disabled={backups.length >= 12}
            onChange={e => set({ ...route, fallbacks: [...backups, e.target.value] })}>
            <option value="" disabled>{backups.length ? "Add a fallback…" : "No fallbacks · Add a model…"}</option>
            {models.filter(m => m.id !== route.primary && !backups.includes(m.id)).map(m =>
              <option key={m.id} value={m.id}>{m.label} · {m.quota}</option>)}
          </select>
        </>}
        <label className="block">
          <input type="checkbox" checked={route.separateReview ?? status?.separateReview ?? false}
            onChange={e => set({ ...route, separateReview: e.target.checked })} /> Prefer the first fallback for citation review
        </label>
        {!!status?.failedCount && <div>
          <details>
            <summary className="cursor-pointer font-medium">Failed files ({status.failedCount})</summary>
            {status.failures?.map(f => <p key={f.id} className="my-1 break-words">{f.name} · {f.error}</p>)}
          </details>
          {status.reading ? <label><input type="checkbox" checked={retryFailed} onChange={e => retryFiles(e.target.checked)} /> Retry failed files once after reading the remaining files</label>
            : <p>Select failed files in the sidebar when this run finishes.</p>}
        </div>}
        {missing && <p role="alert">A selected model is unavailable. Choose a replacement or restore the original settings.</p>}
        {error && <p className="text-rose-700" role="alert">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="btn btn-ghost btn-sm mr-auto" onClick={() => submit({ routing: null })}>Restore original models</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={close}>Close</button>
          {status?.reason && !status.limit && <button type="button" className="btn btn-secondary btn-sm" disabled={missing}
            onClick={() => submit({ retryToken: crypto.randomUUID(), paused: false })}>Retry now</button>}
          {control.paused && !status?.limit && <button type="button" className="btn btn-secondary btn-sm" disabled={missing} onClick={() => submit({ paused: false })}>Apply & resume</button>}
          <button type="submit" className="btn btn-primary btn-sm" disabled={missing}>Apply</button>
        </div>
      </fieldset>
    </Dialog>, document.body,
  );
}
