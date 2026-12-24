import { useRef, useState } from "react";
import {
  defaultWorkflow,
  type Use,
} from "../../../bridge/course-workflow";
import { preserveCourseModels, approveReadingPlan, courseKeys, useCourseValue, type ReadingPlan, type ReadingReport } from "@/lib/course-jobs";
import type { FolderEntity } from "@/lib/types";

const input = "min-w-0 max-w-full rounded-lg border border-slate-200 bg-white p-2 text-sm";
const modes = { manual: "Manual", assisted: "Assisted", auto: "Autonomous" };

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
      {plan.outputs && <p className="text-sm font-medium text-brand-700">
        {[plan.outputs.overview && "Overview", plan.outputs.lesson && "Lesson", plan.outputs.practice && "Practice when useful"].filter(Boolean).join(" · ")}
      </p>}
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
  const dialog = useRef<HTMLDialogElement>(null);
  const adaptive = config.mode !== "manual";
  return (
    <div className="space-y-2 border-b border-slate-100 p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>Source planning · {modes[config.mode]}</strong>
        <button className="btn btn-secondary btn-sm" onClick={() => dialog.current?.showModal()}>
          Edit strategy
        </button>
      </div>
      {adaptive && (
        <p className="text-xs text-slate-600">
          {config.mode === "assisted"
            ? "Review each reading plan before processing."
            : "Automatically select material and check coverage."}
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
        aria-label="Edit strategy"
        ref={dialog}
        className="m-auto w-[min(640px,95vw)] rounded-2xl p-0 shadow-xl backdrop:bg-slate-900/30"
      >
        <div className="flex items-center justify-between border-b border-slate-200 p-4">
          <strong className="text-lg">Edit strategy</strong>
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
              onChange={(e) => { preserveCourseModels(course.id); save({ ...config, mode: e.target.value as typeof config.mode }); }}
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
          {adaptive && (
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
          )}
        </div>
      </dialog>
    </div>
  );
}
