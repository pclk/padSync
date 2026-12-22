import { courseModels, preserveCourseModels, courseKeys, useCourseValue, type RunRecord } from "@/lib/course-jobs";
import { DEFAULT_PROCESSING, PDF_MATHS_LIMITS, PRESETS, processingFor, type Preset, type Processing } from "@/lib/course-processing";
import { estimateRun, type RunEstimate } from "@/lib/pipeline-estimate";
import { singleModel, type CourseSelection } from "@/lib/course-models";
import type { CourseConcept, SourceEntity } from "@/lib/types";


const range = ([low, high]: [number, number]) => low === high ? String(low) : `${low}–${high}`;
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 2 });

function tokenRange(values: [number, number]) {
  const [low, high] = values.map((n) => compact.format(n));
  return low === high ? low : `${low}–${high}`;
}

function Estimate({ estimate }: { estimate: RunEstimate }) {
  return (
    <span className="grid grid-cols-[auto_auto_auto] gap-3 text-xs tabular-nums text-slate-500">
      {[
        ["Input", tokenRange(estimate.inputTokens)],
        ["Output", tokenRange(estimate.outputTokens)],
        ["Thinking", estimate.reasoningTokens === undefined ? "—" : compact.format(estimate.reasoningTokens)],
      ].map(([label, value]) => (
        <span key={label}>{label}<strong className="block whitespace-nowrap font-semibold text-slate-800">{value}</strong></span>
      ))}
    </span>
  );
}

export function ProcessingPresets({ courseId, sources, concepts, faithful }: { faithful: boolean; courseId: string; sources: SourceEntity[]; concepts: CourseConcept[] }) {
  const [prefs, save] = useCourseValue(courseKeys(courseId).processing, DEFAULT_PROCESSING);
  useCourseValue<CourseSelection>(courseKeys(courseId).models, null);
  const base = singleModel(courseModels(courseId).config);
  const current = prefs.selected;
  const settings = processingFor(prefs);
  const change = (patch?: Partial<Processing>) => {
    preserveCourseModels(courseId);
    const overrides = { ...prefs.overrides };
    if (patch) {
      const next = { ...overrides[current], ...patch };
      if (next.maxMathsPages === undefined) delete next.maxMathsPages;
      if (Object.keys(next).length) overrides[current] = next;
      else delete overrides[current];
    }
    else delete overrides[current];
    save({ selected: current, overrides });
  };
  const [runs] = useCourseValue<RunRecord[]>(courseKeys(courseId).runs, []);
  const forecast = (config: Processing) => estimateRun(sources, concepts, { ...config, model: base }, runs, !faithful);
  const estimate = forecast(settings);
  const options = [
    ["commentary", "Write explanations, weekly summaries and personal study notes"],
    ["plainFirst", "Show source pages while writing, except on weeks with ink"],
    ["smallParts", "Read in smaller parts (30,000 instead of 60,000 characters)"],
    ["excludeBookPdfs", "Leave out PDFs in Books, Textbooks, Readings and References folders"],
    ["fullBooks", "Read whole textbooks, including chapters outside the syllabus"],
    ["holdScans", "Hold PDFs when at least half the pages needed OCR"],
  ] as const;
  return (
    <div className="space-y-2 border-b border-slate-100 p-3 text-xs text-slate-600" data-estimate>
      <div className="flex flex-wrap items-center justify-between gap-1">
        <h3 className="font-semibold text-slate-800">Processing preset</h3>
        <span>{sources.length ? `Estimated tokens for ${sources.length} file${sources.length === 1 ? "" : "s"}` : "No files selected for processing"}</span>
      </div>
      <div className="space-y-1" role="group" aria-label="Processing preset">
        {(Object.keys(PRESETS) as Preset[]).map((key) => {
          const config = processingFor(prefs, key);
          const selected = key === current;
          return (
            <button type="button" key={key} aria-pressed={selected} data-preset={key}
              onClick={() => { preserveCourseModels(courseId); save({ ...prefs, selected: key }); }}
              className={`flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-xl border px-3 py-2 text-left ${selected ? "border-brand-500 bg-brand-50" : "border-slate-200 hover:bg-slate-50"}`}>
              <span className="min-w-0">
                <span className={`font-semibold ${selected ? "text-brand-700" : "text-slate-800"}`}>{PRESETS[key].label}</span>
                {prefs.overrides[key] ? " · Custom" : ""}
                <span className="block truncate">{!config.commentary ? "Cited passages" : config.fullBooks ? "Full textbooks" : "Syllabus sections"}</span>
              </span>
              {!!sources.length && <Estimate estimate={selected ? estimate : forecast(config)} />}
            </button>
          );
        })}
      </div>
      {!!sources.length && <p className="tabular-nums">
        ~{range(estimate.minutes)} min · {range(estimate.calls)} {estimate.calls[1] === 1 ? "call" : "calls"}
        {estimate.reasoningTokens === undefined && " · Thinking needs matching run history"}
        {!!estimate.mathsTokens.input && <span className="block">Heavy maths transcription could add ~{compact.format(estimate.mathsTokens.input)} input and ~{compact.format(estimate.mathsTokens.output)} output tokens.</span>}
      </p>}
      {(settings.holdScans || faithful && settings.maxMathsPages !== undefined) && <p>
        PDF checks on · {settings.holdScans && "Hold scans · "}{!faithful ? "Direct reading" : settings.maxMathsPages === undefined ? "No maths limit" : `${settings.maxMathsPages} new maths pages per PDF`}. Estimates include text from files that may be held.
      </p>}
      <p aria-live="polite">
        {settings.commentary ? faithful ? "Source-faithful explanations with independent review." : "Direct reading and AI working with targeted review." : "Source passages only. No generated explanations or personal notes."}
        {settings.plainFirst && " Early preview."} {settings.smallParts ? "Shorter reading batches." : "Standard reading batches."}
        {settings.excludeBookPdfs
          ? ` Leaving out ${estimate.excludedBooks} book PDF${estimate.excludedBooks === 1 ? "" : "s"} from this estimate and update.`
          : settings.fullBooks ? " Full textbooks can use many more calls." : " Syllabus-relevant book sections."}
      </p>
      <details>
        <summary className="cursor-pointer font-medium text-brand-700">Customize {PRESETS[current].label}</summary>
        <div className="mt-2 space-y-2 rounded-lg bg-slate-50 p-3">
          {options.map(([key, label]) => (
            <label key={key} className="flex items-start gap-2">
              <input type="checkbox" checked={!!settings[key]}
                disabled={(key === "plainFirst" && !settings.commentary) || (key === "fullBooks" && settings.excludeBookPdfs)}
                onChange={(e) => change({ [key]: e.target.checked })} />{label}
            </label>
          ))}
          {faithful && <><label className="flex flex-wrap items-center gap-2">
            New maths pages per PDF
            <select className="field text-xs" value={settings.maxMathsPages ?? ""}
              onChange={e => change({ maxMathsPages: e.target.value === "" ? undefined : Number(e.target.value) })}>
              <option value="">No limit</option>
              {PDF_MATHS_LIMITS.map(n => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          <p>Held PDFs stay pending. The maths limit applies after textbook mapping and skips cached pages. Each new page can take up to three readings.</p></>}
          <p>Saved for this course on this device. Changes apply to new jobs. Scans use no model.</p>
          <button type="button" className="font-medium text-brand-700" onClick={() => change()}>Reset {PRESETS[current].label}</button>
        </div>
      </details>
      {!!sources.length && <details>
        <summary className="cursor-pointer">How usage is estimated</summary>
        <div className="mt-1 space-y-1">
          <p>About {compact.format(estimate.sourceTokens)} source tokens at four characters per token. Input includes instructions, topics and repeated evidence. Output assumes 10–35% of the text is selected, plus 400–1,200 tokens per topic when writing explanations.</p>
          <p>Thinking is estimated separately from at least three reported calls covering the same stages, model and effort in recent course runs. A dash means there isn’t enough data.</p>
          <p>Time assumes 45 seconds per call with some parallel work, including {estimate.writingCalls} writing and review calls. {!concepts.length && "Approve topics to include writing."} {faithful ? "The range allows for maths transcription." : "The range allows for local indexing or extra source selection and review."} Caching, tool context, retries, personal notes and extra agents can change usage. Tokens don’t predict subscription quota.</p>
        </div>
      </details>}
    </div>
  );
}
