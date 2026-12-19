import { useRef, useState } from "react";
import {
  defaultModel,
  defaultWorkflow,
  roleDefaults,
  roles,
  type Role,
  type RoleModel,
  type Use,
} from "../../../bridge/course-workflow";
import { approveReadingPlan, courseKeys, useCourseValue, type ReadingPlan, type ReadingReport } from "@/lib/course-jobs";
import { filterEnabledAccounts } from "@/lib/chat-ui";
import { useModelCatalog } from "@/lib/task-models";
import type { FolderEntity } from "@/lib/types";

const input = "min-w-0 max-w-full rounded-lg border border-slate-200 bg-white p-2 text-sm";
const modes = { manual: "Manual", assisted: "Assisted", auto: "Autonomous" };

function RolePicker({
  role,
  models,
  model,
  effort,
  backup,
  set,
}: {
  role: Role;
  models: RoleModel[];
  model?: string;
  effort?: string;
  backup?: boolean;
  set: (model: string, effort: string) => void;
}) {
  const def = roleDefaults[role];
  const title = def.label + (backup ? " fallback" : "");
  const standard = defaultModel(role, models);
  const current = model ? models.find((m) => m.id === model) : backup ? undefined : standard;
  const options = current?.effortOptions ?? [];
  const selected = effort ?? (model || backup ? "" : def.effort);
  return (
    <div className="grid grid-cols-[1fr_7rem] gap-2">
      <select
        className={input}
        aria-label={title + " model"}
        value={model ?? ""}
        onChange={(e) => set(e.target.value, e.target.value || backup ? "" : def.effort)}
      >
        <option value="">
          {backup ? "No fallback" : "Default · " + def.name + (standard ? " · " + standard.label : " (unavailable)")}
        </option>
        {model && !current && <option value={model}>Unavailable · {model}</option>}
        {models
          .filter((m) => role !== "maths" || !m.id.startsWith("antigravity:"))
          .map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
      </select>
      <select
        className={input}
        aria-label={title + " effort"}
        value={selected}
        disabled={!current || !options.length}
        onChange={(e) => set(model ?? "", e.target.value)}
      >
        <option value="">Auto</option>
        {selected && !options.includes(selected) && <option value={selected}>{selected}</option>}
        {options.map((e) => (
          <option key={e} value={e}>
            {e}
          </option>
        ))}
      </select>
    </div>
  );
}

function PlanDetails({ report }: { report: ReadingReport }) {
  const { proposal, coverage } = report;
  return (
    <div className="space-y-1 text-sm">
      <p>{proposal.strategy}</p>
      <p className="text-xs text-slate-600">{proposal.criteria.join(" · ")}</p>
      {coverage && (
        <>
          <p>
            {coverage.rounds} supplementary rounds · {coverage.gaps.length} reported gaps
          </p>
          <p>{coverage.reason}</p>
          {coverage.gaps.map((g) => (
            <p key={g.topic} className="text-amber-800">
              {g.topic} · {g.missing}
            </p>
          ))}
        </>
      )}
    </div>
  );
}

function Approval({
  course,
  plan,
  dismiss,
  onError,
}: {
  course: FolderEntity;
  plan: ReadingPlan;
  dismiss: () => void;
  onError: (message: string) => void;
}) {
  const [changes, setChanges] = useState<Record<string, Use>>({});
  const [busy, setBusy] = useState(false);
  const files = plan.proposal.files;
  const primary = files.filter((f) => (changes[f.id] ?? f.use) === "read");
  const approve = async () => {
    setBusy(true);
    try {
      await approveReadingPlan(course, plan.jobId, changes);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-label="Review source plan" className="space-y-3 rounded-xl border border-brand-200 bg-brand-50 p-3">
      <strong>Review source plan · {plan.scope}</strong>
      <PlanDetails report={plan} />
      {plan.estimate && (
        <p className="text-xs">Original primary selection · {plan.estimate}, excluding coverage checks and supplements.</p>
      )}
      <p className="text-xs">Reserve files are available only for missing evidence. Skipped files stay pending.</p>
      <div className="max-h-72 divide-y divide-slate-200 overflow-y-auto">
        {files.map((f) => (
          <div key={f.id} className="flex items-center justify-between gap-2 py-2">
            <div className="min-w-0 text-xs">
              <strong className="break-all">{f.path}</strong>
              <p>{f.pages ? "Pages " + f.pages : f.estimate ? f.estimate + " pages" : ""}</p>
              {f.reason}
            </div>
            <select
              className={input + " shrink-0"}
              aria-label={"Reading choice for " + f.path}
              value={changes[f.id] ?? f.use}
              onChange={(e) => setChanges({ ...changes, [f.id]: e.target.value as Use })}
            >
              <option value="read">Read first</option>
              <option value="reserve">Reserve</option>
              <option value="skip">Skip</option>
            </select>
          </div>
        ))}
      </div>
      <div className="flex gap-2">
        <button className="btn btn-primary btn-sm" disabled={busy || !primary.length} onClick={() => void approve()}>
          Approve · read {primary.length} first
        </button>
        <button className="btn btn-secondary btn-sm" disabled={busy} onClick={dismiss}>
          Dismiss
        </button>
      </div>
    </section>
  );
}

export function CourseWorkflow({ course, onError }: { course: FolderEntity; onError: (message: string) => void }) {
  const keys = courseKeys(course.id);
  const [config, save] = useCourseValue(keys.workflow, defaultWorkflow);
  const [pending, clear] = useCourseValue<ReadingPlan | null>(keys.readingPlan, null);
  const [report] = useCourseValue<ReadingReport | null>(keys.readingReport, null);
  const { accounts, disabled } = useModelCatalog();
  const models = filterEnabledAccounts(accounts, disabled).flatMap((a) =>
    a.models.map((m) => ({
      id: [a.agent, a.id, m.id].join(":"),
      label: m.label + " (" + a.label + ")",
      effortOptions: m.efforts,
    })),
  );
  const dialog = useRef<HTMLDialogElement>(null);
  const adaptive = config.mode !== "manual";
  return (
    <div className="space-y-2 border-b border-slate-100 p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>Source planning · {modes[config.mode]}</strong>
        <button className="btn btn-secondary btn-sm" onClick={() => dialog.current?.showModal()}>
          Strategy &amp; model roles
        </button>
      </div>
      {adaptive && (
        <p className="text-xs text-slate-600">
          {config.mode === "assisted"
            ? "Review each reading plan before processing."
            : "Automatically select material and check coverage."}{" "}
          Role settings apply to this course, including scheduled runs.
        </p>
      )}
      {pending && (
        <Approval key={pending.jobId} course={course} plan={pending} dismiss={() => clear(null)} onError={onError} />
      )}
      {report && (
        <details className="rounded-lg bg-slate-50 p-2">
          <summary className="cursor-pointer font-medium">Last source decisions · {report.scope}</summary>
          <PlanDetails report={report} />
          <div className="mt-2 max-h-56 overflow-y-auto">
            {report.proposal.files.map((f) => (
              <p key={f.id} className="break-words py-1 text-xs">
                <strong>
                  {report.coverage?.added.includes(f.id) ? "Supplement" : f.use} · {f.path}
                </strong>{" "}
                · {f.reason}
              </p>
            ))}
          </div>
        </details>
      )}
      <dialog
        aria-label="Strategy and model roles"
        ref={dialog}
        className="m-auto w-[min(640px,95vw)] rounded-2xl p-0 shadow-xl backdrop:bg-slate-900/30"
      >
        <div className="flex items-center justify-between border-b border-slate-200 p-4">
          <strong className="text-lg">Strategy &amp; model roles</strong>
          <button className="btn btn-primary btn-sm" onClick={() => dialog.current?.close()}>
            Done
          </button>
        </div>
        <div className="max-h-[74dvh] space-y-4 overflow-auto p-4 text-slate-800">
          <label className="flex items-center justify-between">
            Source planning
            <select
              className={input}
              value={config.mode}
              onChange={(e) => save({ ...config, mode: e.target.value as typeof config.mode })}
            >
              {Object.entries(modes).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <p className="text-xs text-slate-600">
            Manual reads your selection. Assisted proposes a plan for approval. Autonomous also approves it. Both planning
            modes check coverage and can split PDFs across weeks during AI week assignment. Changes save on this device.
          </p>
          {adaptive ? (
            <>
              <label className="block">
                Course priorities
                <textarea
                  className={input + " mt-1 w-full"}
                  placeholder="Prefer my L1 lectures. Use readings only for missing proofs."
                  maxLength={1000}
                  value={config.instructions}
                  onChange={(e) => save({ ...config, instructions: e.target.value })}
                />
              </label>
              <label className="block">
                Reusable strategy
                <textarea
                  className={input + " mt-1 w-full"}
                  maxLength={900}
                  placeholder="Generated on the first update"
                  value={config.strategy}
                  onChange={(e) => save({ ...config, strategy: e.target.value })}
                />
              </label>
              <label className="block">
                Coverage criteria · one per line
                <textarea
                  className={input + " mt-1 w-full"}
                  maxLength={500}
                  value={config.criteria.join("\n")}
                  onChange={(e) => save({ ...config, criteria: e.target.value.split("\n") })}
                />
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={config.locked}
                  onChange={(e) => save({ ...config, locked: e.target.checked })}
                />
                Keep my strategy and criteria unchanged
              </label>
              <label className="flex items-center justify-between">
                Supplementary rounds · up to two files each
                <select
                  className={input}
                  value={config.rounds}
                  onChange={(e) => save({ ...config, rounds: +e.target.value })}
                >
                  {[0, 1, 2].map((n) => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              </label>
            </>
          ) : (
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={config.useRoles}
                onChange={(e) => save({ ...config, useRoles: e.target.checked })}
              />
              Use separate models in Manual mode
            </label>
          )}
          {(adaptive || config.useRoles) && (
            <>
              <strong className="block border-t border-slate-200 pt-3">Models for this course</strong>
              <p className="text-xs text-slate-600">
                These choices override preset models, extraction and citation routing. A live recovery override takes
                priority. Estimates still use preset pricing.
              </p>
              {roles.map((role) => {
                const current = config.roles[role] ?? {};
                const choose = (backup: boolean) => (model: string, effort: string) =>
                  save({
                    ...config,
                    roles: {
                      ...config.roles,
                      [role]: { ...current, ...(backup ? { fallback: model, fallbackEffort: effort } : { model, effort }) },
                    },
                  });
                return (
                  <fieldset className="space-y-1" key={role}>
                    <legend className="font-medium">{roleDefaults[role].label}</legend>
                    <RolePicker
                      role={role}
                      models={models}
                      model={current.model}
                      effort={current.effort}
                      set={choose(false)}
                    />
                    <RolePicker
                      role={role}
                      models={models}
                      model={current.fallback}
                      effort={current.fallbackEffort}
                      backup
                      set={choose(true)}
                    />
                  </fieldset>
                );
              })}
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={config.escalate}
                  onChange={(e) => save({ ...config, escalate: e.target.checked })}
                />
                Use the orchestrator for disputed maths and one retry when all quotations fail validation.
              </label>
              <button className="btn btn-secondary btn-sm" onClick={() => save({ ...config, roles: {} })}>
                Reset model roles
              </button>
            </>
          )}
        </div>
      </dialog>
    </div>
  );
}
