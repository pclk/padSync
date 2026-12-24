import { useEffect, useRef, useState } from "react";
import { courseKeys, startPipeline, useCourseValue } from "@/lib/course-jobs";
import { DEFAULT_PROCESSING, PRESETS, processingFor } from "@/lib/course-processing";
import {
  courseWeeks,
  defaultPlan,
  editPlan,
  estimateFiles,
  handwritingSettings,
  pickerWeeks,
  qualityControls,
  sourceSelection,
  type FileChoice,
  type PlanEdit,
  type SelectionRow,
  type SourcePlan,
} from "@/lib/source-plan";
import { checkPdf } from "@/lib/inspect-pdf";
import type { FolderEntity, SourceEntity } from "@/lib/types";

export function useSourceSelection(courseId: string, course: FolderEntity | null | undefined, sources: SourceEntity[] | undefined, picked?: Set<string>) {
  const keys = courseKeys(courseId);
  const [plan, save] = useCourseValue(keys.sourcePlan, defaultPlan);
  const [prefs] = useCourseValue(keys.processing, DEFAULT_PROCESSING);
  const data = course?.data.course;
  if (!data || !course || !sources) return;
  const ids = picked && sources.filter(s => !s.deleted && s.data.state !== "deleted" && picked.has(s.id)).map(s => s.id);
  const processing = processingFor(prefs);
  const selection = sourceSelection(sources, plan, data, ids, processing.excludeBookPdfs);
  return {
    ...selection, ids, processing, course: data, preset: PRESETS[prefs.selected]?.label,
    reprocessing: selection.files.length > 0 && selection.files.every(s => s.data.state === "processed"),
    ready: courseWeeks(data).length > 0,
    assign: () => startPipeline(course, "assign", { only: ids }),
    plan,
    available: pickerWeeks(course.data.course!, sources, plan),
    code: course.data.course!.code,
    estimates: estimateFiles(sourceSelection(sources, plan, data, ids)),
    edit: (patch: PlanEdit) => save(editPlan(plan, patch, sources)),
  };
}
export type SourceReview = NonNullable<ReturnType<typeof useSourceSelection>>;
type Review = SourceReview;
type Check = Awaited<ReturnType<typeof checkPdf>>;
const keyOf = (r: SelectionRow) => r.id + "-" + r.fingerprint + "-" + (r.choice.pages ?? "");

function Scope({ review: r }: { review: Review }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div role="group" aria-label="Weeks to update" className="flex max-w-full flex-wrap gap-1.5">
        {(["all", "only", "through"] as const).map(mode =>
          <button key={mode} type="button" className="btn btn-secondary !px-3 capitalize"
            aria-pressed={r.plan.mode === mode} disabled={mode !== "all" && !r.available.length}
            onClick={() => r.edit({ mode, week: r.available.includes(r.plan.week) ? r.plan.week : (r.available[0] ?? 1) })}>
            {mode === "all" ? "All weeks" : mode}
          </button>)}
      </div>
      {r.plan.mode !== "all" && (
        <select
          className="field min-h-10 min-w-32 flex-1"
          aria-label="Teaching week"
          value={r.plan.week}
          onChange={(e) => r.edit({ week: +e.target.value })}
        >
          {r.available.map((n) => (
            <option key={n} value={n}>
              Week {n}
            </option>
          ))}
        </select>
      )}
      <span className="text-xs tabular-nums text-slate-600">
        {r.files.length} of {r.rows.length} files in this update
      </span>
    </div>
  );
}

export function SourceInspection({ review: r }: { review: Review }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [assigning, setAssigning] = useState(false);
  const [error, setError] = useState("");
  const assign = async () => {
    setAssigning(true);
    setError("");
    try {
      await r.assign();
      ref.current?.close();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setAssigning(false);
    }
  };
  const [opened, setOpened] = useState(false);
  const [filter, setFilter] = useState("all");
  const [find, setFind] = useState("");
  const [results, setResults] = useState<Record<string, Check | string>>({});
  const [active, setActive] = useState("");
  const [preview, setPreview] = useState("");
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const inspect = async (rows: SelectionRow[]) => {
    const stop = new AbortController();
    controller.current = stop;
    for (const row of rows) {
      if (stop.signal.aborted) break;
      setActive(row.id);
      const info = await checkPdf(r.code, row.path, row.fingerprint, row.choice.pages, row.admin, stop.signal).catch(
        (e: Error) => e.message,
      );
      if (!stop.signal.aborted) setResults((old) => ({ ...old, [keyOf(row)]: info }));
    }
    setActive("");
  };
  const pdfs = r.rows.filter((row) => !row.reason && row.pdf);
  const matches = new Map<string, string>();
  const rows = (opened ? r.rows : [])
    .map((row) => {
      const result = results[keyOf(row)];
      const checked = typeof result === "object" ? result : undefined;
      const same = checked?.textHash && matches.get(checked.textHash);
      if (checked?.textHash) matches.set(checked.textHash, row.path);
      const warnings = [...row.warnings];
      if (same && !row.duplicate) warnings.push("Matching extracted text in " + same + ". Check images and annotations.");
      if (typeof result === "string") warnings.push(result);
      return { row, checked, warnings };
    })
    .filter(
      ({ row, checked, warnings }) =>
        (!find || row.path.toLowerCase().includes(find.toLowerCase())) &&
        (filter === "all" ||
          (filter === "included" && !row.reason) ||
          (filter === "held" && row.reason) ||
          (filter === "unknown" && !row.week) ||
          (filter === "ai" && row.assignment && row.week) ||
          (filter === "review" && (warnings.length || checked?.broken || checked?.soft || checked?.sparse || checked?.ocr))),
    )
    .sort(
      (a, b) =>
        Number(!!a.row.reason) - Number(!!b.row.reason) ||
        (b.checked?.fresh ?? 0) - (a.checked?.fresh ?? 0) ||
        b.row.size - a.row.size,
    );
  return (
    <div className="border-b border-slate-100 p-3 text-sm">
      <Scope review={r} />
      <button
        className="btn btn-secondary btn-sm mt-2"
        onClick={() => {
          setOpened(true);
          ref.current?.showModal();
        }}
      >
        Inspect sources
      </button>
      <span className="ml-2 text-xs text-slate-500">Also applies to scheduled updates</span>
      <dialog
        ref={ref}
        onClose={() => {
          controller.current?.abort();
          setOpened(false);
        }}
        aria-label="Inspect sources"
        className="m-auto w-[min(960px,95vw)] rounded-2xl p-0 shadow-xl backdrop:bg-slate-900/30"
      >
        <div className="flex max-h-[86dvh] flex-col text-sm text-slate-800">
          <header className="max-h-[60dvh] shrink-0 space-y-3 overflow-y-auto border-b border-slate-200 p-4">
            <div className="flex items-center justify-between gap-2">
              <strong className="text-lg">Inspect sources · {r.code}</strong>
              <button className="btn btn-primary btn-sm" onClick={() => ref.current?.close()}>
                Done
              </button>
            </div>
            <Scope review={r} />
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              <button
                className="btn btn-secondary btn-sm"
                disabled={!r.candidates.length || assigning || !!active}
                onClick={() => void assign()}
              >
                Assign weeks with AI · {r.candidates.length}
              </button>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={!!r.plan.autoAssign}
                  onChange={(e) => r.edit({ autoAssign: e.target.checked })}
                />
                Auto-assign after scans
              </label>
              {r.groups.length > 0 && (
                <label className="flex items-center gap-2">
                  Lecture group
                  <select className="select select-sm" value={r.plan.lectureGroup ?? 0}
                    onChange={(e) => r.edit({ lectureGroup: +e.target.value })}>
                    <option value={0}>All groups</option>
                    {r.groups.map((group) => <option key={group} value={group}>L{group} and shared</option>)}
                  </select>
                </label>
              )}
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={r.plan.lectures} onChange={(e) => r.edit({ lectures: e.target.checked })} />
                Treat lecture numbers as week numbers
              </label>
            </div>
            <p className="text-xs text-slate-600">
              {!r.ready && <strong>Approve syllabus topics with teaching weeks first. </strong>}
              AI compares short samples from unassigned files with the full syllabus, even during a week limit. Manual
              choices and week labels win. Limited updates skip uncertain matches. File ticks narrow one run. Automatic scans
              use the saved choices on this device.
            </p>
            <details className="text-sm">
              <summary className="cursor-pointer font-medium">Source quality and reuse</summary>
              <label className="mt-3 flex items-center gap-2">Lesson writing
                <select className="field" disabled={!!active || assigning} value={r.plan.teaching ?? "balanced"}
                  onChange={e=>r.edit({teaching:e.target.value as SourcePlan["teaching"]})}>
                  <option value="learning">Learning-first · more original examples</option>
                  <option value="balanced">Balanced · read originals and solve</option>
                  <option value="faithful">Source-faithful · transcribe and verify</option>
                </select>
              </label>
              <p className="text-xs text-slate-600">{r.plan.teaching==="faithful"
                ? "Reprocess files to transcribe maths, recover supplied answers and independently check the writing."
                : "The writer reads original pages directly. Only flagged claims get a second review. AI working is labelled and excluded from grading."}</p>
              <label className="mt-3 flex items-center gap-2">
                <input type="checkbox" disabled={!!active || assigning} checked={!!r.plan.requireAll}
                  onChange={e=>r.edit({requireAll:e.target.checked})} />
                Require every eligible file in automatic plans
              </label>
              <label className="mt-3 flex items-center gap-2">Keep plan capacity free
                <select className="field" disabled={!!active || assigning} value={r.plan.reservePercent ?? 0}
                  onChange={e=>r.edit({reservePercent:Number(e.target.value)})}>
                  {[0,5,10,20,30].map(n=><option key={n} value={n}>{n ? n+"% where usage is reported" : "Provider limits only"}</option>)}
                </select>
              </label>
              {r.plan.teaching==="faithful" && <>
                <label className="mt-3 flex items-center gap-2">Handwriting detail
                  <select className="field" disabled={!!active || assigning} value={handwritingSettings(r.plan).inkDetail??""}
                    onChange={e=>r.edit({inkDetail:(e.target.value||null) as SourcePlan["inkDetail"]})}>
                    <option value="">Automatic · complete for maths</option>
                    <option value="answers">Answers only</option>
                    <option value="standard">Standard · matching lines</option>
                    <option value="complete">Complete working · check each step</option>
                    <option value="archival">Archival · include notes and crossings-out</option>
                  </select>
                </label>
                <label className="mt-3 flex items-center gap-2">Handwriting verification
                  <select className="field" disabled={!!active || assigning} value={handwritingSettings(r.plan).handwriting}
                    onChange={e=>r.edit({handwriting:e.target.value as import("../../../bridge/handwriting").VerificationMode})}>
                    <option value="economy">Economy · one read</option>
                    <option value="balanced">Balanced · independent checks</option>
                    <option value="strict">Strict · require symbolic verification</option>
                    <option value="manual">Manual · approve every answer</option>
                  </select>
                </label>
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  <label>Extra readings per dispute
                    <select className="field w-full" disabled={!!active || assigning || r.plan.handwriting==="economy"} value={r.plan.inkRetries??2}
                      onChange={e=>r.edit({inkRetries:Number(e.target.value)})}>
                      <option value={0}>None</option><option value={1}>One</option><option value={2}>Two with escalation</option>
                    </select>
                  </label>
                  <label>Extra tokens per run
                    <select className="field w-full" disabled={!!active || assigning || r.plan.handwriting==="economy" || r.plan.inkRetries===0}
                      value={r.plan.inkBudget??48000} onChange={e=>r.edit({inkBudget:Number(e.target.value)})}>
                      {[16000,32000,48000,96000].map(n=><option key={n} value={n}>{n.toLocaleString()}</option>)}
                    </select>
                  </label>
                  <p className="text-xs text-slate-600 sm:col-span-2">The extra token budget is checked between automatic retries. A call may finish over budget. Economy uses one reading.</p>
                </div>
              </>}
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                {qualityControls(r.plan).map(({ key, label, enabled }) => (
                  <label key={key} className="flex items-center gap-2">
                    <input type="checkbox" checked={enabled} disabled={!!active || assigning}
                      onChange={e => r.edit({quality: {...r.plan.quality, [key]: e.target.checked}})} />
                    {label}
                  </label>
                ))}
              </div>
              <p className="mt-2 text-xs text-slate-600">Source-faithful mode can recover grading keys from original solutions. Reprocess the files after switching modes.</p>
            </details>
            {error && (
              <p role="alert" className="text-xs text-red-700">
                {error}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <input
                type="search"
                className="min-w-0 flex-1 rounded-lg border border-slate-200 p-2"
                placeholder="Find a file or folder"
                aria-label="Find a file or folder"
                value={find}
                onChange={(e) => setFind(e.target.value)}
              />
              <select aria-label="Filter inspection" value={filter} onChange={(e) => setFilter(e.target.value)}>
                <option value="all">All files</option>
                <option value="included">Included</option>
                <option value="held">Waiting</option>
                <option value="unknown">Unassigned</option>
                <option value="ai">AI assigned</option>
                <option value="review">Warnings</option>
              </select>
              {active ? (
                <button className="btn btn-secondary btn-sm" onClick={() => controller.current?.abort()}>
                  Stop checking
                </button>
              ) : (
                <button className="btn btn-secondary btn-sm" disabled={!pdfs.length} onClick={() => void inspect(pdfs)}>
                  Check {pdfs.length} included PDFs
                </button>
              )}
            </div>
            <p className="text-xs text-slate-500">
              PDF checks use local extraction and OCR without AI calls. Maths counts precede syllabus filtering. Enter
              original pages like 4-12, 17 to include an assigned chapter, even if books are excluded. Enter all to revisit a
              partial file.
            </p>
          </header>
          <div className="min-h-0 overflow-auto divide-y divide-slate-100 px-4">
            {!rows.length && <p className="py-8 text-center text-slate-500">No matching files</p>}
            {rows.map(({ row, checked, warnings }) => {
              const update = (patch: FileChoice) =>
                r.edit({ id: row.id, fingerprint: row.fingerprint, choice: { ...row.choice, ...patch } });
              return (
                <div key={row.id} className="space-y-1.5 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <strong className="break-all">{row.path}</strong>
                    <span className={row.reason ? "text-slate-500" : "font-medium text-brand-700"}>
                      {row.reason || "Included"}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-slate-500">
                      {(row.size / 1e6).toLocaleString(undefined, { maximumFractionDigits: 2 })} MB
                    </span>
                    <select
                      aria-label={"Week for " + row.path}
                      value={row.choice.week ?? ""}
                      onChange={(e) => update({ week: e.target.value ? +e.target.value : undefined })}
                      className="rounded-lg border border-slate-200 p-1.5"
                    >
                      <option value="">Auto · {row.inferred ? "Week " + row.inferred : "Unassigned"}</option>
                      <option value="0">Leave unassigned</option>
                      {r.available.map((n) => (
                        <option key={n} value={n}>
                          Week {n}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label={"Handling for " + row.path}
                      className="rounded-lg border border-slate-200 p-1.5"
                      value={row.choice.role ?? ""}
                      onChange={(e) => update({ role: (e.target.value as FileChoice["role"]) || undefined })}
                    >
                      <option value="">Use</option>
                      <option value="reference">Reference only</option>
                      <option value="hold">Hold</option>
                      <option value="replace">Wait for replacement</option>
                    </select>
                    {row.pdf && (
                      <>
                        <input
                          aria-label={"PDF pages for " + row.path}
                          className="w-32 rounded-lg border border-slate-200 p-1.5"
                          placeholder="PDF pages · all"
                          maxLength={512}
                          value={row.choice.pages ?? ""}
                          onChange={(e) => update({ pages: e.target.value })}
                        />
                        <button
                          disabled={!!active}
                          className="btn btn-ghost btn-sm"
                          onClick={() => {
                            setPreview(row.id);
                            void inspect([row]);
                          }}
                        >
                          {active === row.id ? "Checking…" : "Check PDF"}
                        </button>
                      </>
                    )}
                  </div>
                  {row.assignment && (
                    <p className={row.week || row.textbook ? "text-xs text-brand-700" : "text-xs text-amber-800"}>{row.assignment}</p>
                  )}
                  {row.choice.role === "replace" && (
                    <p className="text-xs">
                      Replace the original in the Mac course folder and scan again. Check page ranges after replacement.
                    </p>
                  )}
                  {warnings.map((warning, i) => (
                    <p className="text-xs text-amber-800" key={i}>
                      {warning}
                    </p>
                  ))}
                  {checked && (
                    <>
                      <button
                        className="text-left text-xs text-brand-700"
                        onClick={() => setPreview(preview === row.id ? "" : row.id)}
                      >
                        {checked.summary} · {preview === row.id ? "Hide" : "Show"} page {checked.sample}
                      </button>
                      {preview === row.id && (
                        <div className="grid gap-3 rounded-lg bg-slate-50 p-3 sm:grid-cols-2">
                          <img
                            loading="lazy"
                            src={"data:image/jpeg;base64," + checked.image}
                            alt={"Page " + checked.sample}
                          />
                          <div className="min-w-0 whitespace-pre-wrap break-words text-xs">
                            <strong>Extracted text · page {checked.sample}</strong>
                            {"\n\n"}
                            {checked.excerpt || "No readable text"}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </dialog>
    </div>
  );
}
