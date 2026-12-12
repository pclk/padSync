import { useAccountUsage, atLimit, blockedUntil, effectiveWindows, resetsIn, readingAge } from "@/lib/account-usage";
import { describeModel, modelChoice } from "@/lib/chat-ui";
import { courseKeys, useCourseValue } from "@/lib/course-jobs";
import { DEFAULT_PROCESSING, PRESETS, processingFor, type Preset, type Processing } from "@/lib/course-processing";
import { estimateRun, type RunEstimate } from "@/lib/pipeline-estimate";
import { taskModel, useModelCatalog, useTaskModel } from "@/lib/task-models";
import type { CourseConcept, SourceEntity } from "@/lib/types";
import { ModelPicker } from "../chat/ModelPicker";

const range = ([low, high]: [number, number]) => low === high ? String(low) : `${low}–${high}`;
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 2 });

function Estimate({ estimate }: { estimate: RunEstimate }) {
  return (
    <span className="text-xs tabular-nums text-slate-600">
      <strong className="font-semibold text-slate-800">{range(estimate.calls)} {estimate.calls[1] === 1 ? "call" : "calls"}</strong>
      {" · "}{range(estimate.minutes)} min · {compact.format(estimate.sourceTokens)} source tokens
    </span>
  );
}

export function ProcessingPresets({ courseId, sources, concepts }: { courseId: string; sources: SourceEntity[]; concepts: CourseConcept[] }) {
  const [prefs, save] = useCourseValue(courseKeys(courseId).processing, DEFAULT_PROCESSING);
  const { accounts, fallback, disabled } = useModelCatalog();
  const [pipeline] = useTaskModel("pipeline");
  const base = pipeline ?? taskModel("pipeline");
  const usage = useAccountUsage();
  const current = prefs.selected;
  const settings = processingFor(prefs);
  const change = (patch?: Partial<Processing>) => {
    const overrides = { ...prefs.overrides };
    if (patch) overrides[current] = { ...overrides[current], ...patch };
    else delete overrides[current];
    save({ selected: current, overrides });
  };
  const choice = settings.model ?? base;
  const { account } = describeModel(accounts, choice);
  const reading = usage.find((x) => x.account === (choice.options.account ?? account?.id ?? choice.agent) && x.agent === choice.agent);
  const tight = reading && effectiveWindows(reading).sort((a, b) => a.leftPercent - b.leftPercent)[0];
  const estimate = estimateRun(sources, concepts, settings);
  const options = [
    ["commentary", "Write and check explanations, weekly summaries and personal study notes"],
    ["plainFirst", "Show source pages while writing, except on weeks with ink"],
    ["smallParts", "Read in smaller parts (30,000 instead of 60,000 characters)"],
    ["fullBooks", "Read whole textbooks, including chapters outside the syllabus"],
  ] as const;
  return (
    <div className="space-y-2 border-b border-slate-100 p-3 text-xs text-slate-600" data-estimate>
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h3 className="font-semibold text-slate-800">Processing preset</h3>
        <span>{sources.length ? `Estimates for ${sources.length} file${sources.length === 1 ? "" : "s"}` : "No files selected for processing"}</span>
      </div>
      <div className="space-y-1" role="group" aria-label="Processing preset">
        {(Object.keys(PRESETS) as Preset[]).map((key) => {
          const config = processingFor(prefs, key);
          const model = describeModel(accounts, config.model ?? base);
          const selected = key === current;
          return (
            <button type="button" key={key} aria-pressed={selected} data-preset={key}
              onClick={() => save({ ...prefs, selected: key })}
              className={`flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-xl border px-3 py-2 text-left ${selected ? "border-brand-500 bg-brand-50" : "border-slate-200 hover:bg-slate-50"}`}>
              <span className="min-w-0">
                <span className={`font-semibold ${selected ? "text-brand-700" : "text-slate-800"}`}>{PRESETS[key].label}</span>
                {prefs.overrides[key] ? " · Custom" : key === "moderate" ? " · Recommended" : ""}
                <span className="block truncate">{model.label}{model.effort && ` · ${model.effort}`}</span>
              </span>
              {!!sources.length && <Estimate estimate={estimateRun(sources, concepts, config)} />}
            </button>
          );
        })}
      </div>
      <p aria-live="polite">
        {settings.commentary ? "Checked explanations and summaries." : "Source passages only. No generated explanations or personal notes."}
        {settings.plainFirst && " Early preview."} {settings.smallParts ? "Shorter reading batches." : "Standard reading batches."}
        {settings.fullBooks ? " Full textbooks can use many more calls." : " Syllabus-relevant book sections."}
      </p>
      <div className="flex flex-wrap items-center gap-x-2">
        <ModelPicker accounts={accounts} fallback={fallback} disabledModels={disabled} value={choice}
          prefix={PRESETS[current].label} onChange={(next) => change({ model: modelChoice(next) })} />
        {settings.model && <button className="text-brand-700" onClick={() => change({ model: undefined })}>Use pipeline model</button>}
        <span>{reading && atLimit(reading) ? `At limit · usable again ${resetsIn(blockedUntil(reading))}`
          : reading && tight ? `${Math.round(tight.leftPercent)}% left · ${tight.label} · read ${readingAge(reading.at)}` : "No quota reading"}</span>
      </div>
      <details>
        <summary className="cursor-pointer font-medium text-brand-700">Customize {PRESETS[current].label}</summary>
        <div className="mt-2 space-y-2 rounded-lg bg-slate-50 p-3">
          {options.map(([key, label]) => (
            <label key={key} className="flex items-start gap-2">
              <input type="checkbox" checked={settings[key]} disabled={key === "plainFirst" && !settings.commentary}
                onChange={(e) => change({ [key]: e.target.checked })} />{label}
            </label>
          ))}
          <p>Saved for this course on this device. Changes apply to new jobs. Scans use no model.</p>
          <button type="button" className="font-medium text-brand-700" onClick={() => change()}>Reset {PRESETS[current].label}</button>
        </div>
      </details>
      {!!sources.length && <details>
        <summary className="cursor-pointer">How usage is estimated</summary>
        <p className="mt-1">{estimate.writingCalls} calls for writing and checks included across about {estimate.weeks} weeks.
          {!concepts.length && " Approve topics to include writing."} Ranges allow for maths pages. Source tokens cover extracted text only, at roughly four characters per token.
          Images, prompts, output and reasoning use additional tokens. Cache hits can reduce usage, and personal notes, retries and sub-agents can add calls.
          Time assumes 45 seconds per call with some parallel work. Quota shows the last reported balance. A call has no fixed quota cost.</p>
      </details>}
    </div>
  );
}
