import { useEffect, useState } from "react";
import { applyCourseRefresh, planCourseRefresh, StalePlan, type CourseRefreshPlan } from "@/lib/course-refresh";
import { recordApplied } from "@/lib/course-jobs";
import type { PipelineResult } from "@/lib/pipeline";
import { Dialog } from "../Dialog";
import { CourseWarnings } from "./CourseWarnings";
import { studyTitle } from "@/lib/weekly-pages";

// Before a refresh changes an annotated course (FT-022): the pages, where the ink on them goes,
// the cards resting on what changed, and why files a partial scan couldn't see were kept. Cancel
// writes nothing; Apply writes exactly what's shown (or shows the new plan if the course moved on).

const ACTION: Record<string, string> = { add: "new", update: "updated", personal: "For you updated", unchanged: "unchanged", orphan: "to the orphan tray", delete: "removed (nothing on it)" };

export function RefreshPreview({ courseId, pending, onClose, onApplied }: { courseId: string; pending: { jobId: string; result: PipelineResult }; onClose(): void; onApplied(): void }) {
  const [plan, setPlan] = useState<CourseRefreshPlan | null>(null);
  const [tab, setTab] = useState<"pages" | "ink" | "cards" | "notes">("pages");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { void planCourseRefresh(courseId, pending.jobId, pending.result).then(setPlan, (e) => setStatus((e as Error).message)); }, [courseId, pending]);

  const apply = async () => {
    if (!plan) return;
    setBusy(true);
    try {
      const applied = await applyCourseRefresh(plan, pending.result);
      await recordApplied(courseId, applied, pending.result);
      onApplied();
    } catch (e) {
      if (e instanceof StalePlan) { setPlan(e.plan); setStatus(e.message); } else setStatus((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const changed = plan?.pages.flatMap((p) => p.sections.filter((s) => s.action !== "unchanged").map((s) => ({ page: studyTitle(p), created: !!p.create, ...s }))) ?? [];
  const empty = plan && !changed.length && !plan.cards.length && !plan.evidence.length;
  return (
    <Dialog title="Preview course refresh" onClose={onClose} onSubmit={() => void apply()} size="max-w-2xl">
      {!plan ? <p className="mt-2 text-sm text-slate-500">Working out what would change…</p> : (
        <div className="mt-2 space-y-3 text-sm" data-refresh-preview>
          <p role="status" className="text-slate-700" data-refresh-summary>
            {empty ? "No changes to existing pages, cards, or ink." : `${changed.length} page section${changed.length === 1 ? "" : "s"} · ${plan.annotations.reduce((n, a) => n + a.ink, 0)} pieces of ink on changed pages · ${plan.cards.length} card${plan.cards.length === 1 ? "" : "s"} to review`}
            {plan.sources.length ? ` · ${plan.sources.length} file${plan.sources.length === 1 ? "" : "s"} marked` : ""}
          </p>
          <div role="tablist" className="flex gap-1">
            {(["pages", "ink", "cards", "notes"] as const).map((t) => (
              <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => setTab(t)} className={`rounded-lg px-3 py-1 ${tab === t ? "bg-brand-600 text-on-accent" : "bg-slate-100 text-slate-700"}`}>
                {t === "pages" ? `Pages ${changed.length}` : t === "ink" ? `Annotations ${plan.annotations.length}` : t === "cards" ? `Affected cards ${plan.cards.length}` : `Your notes ${plan.evidence.length}`}
              </button>
            ))}
          </div>
          <ul className="max-h-72 space-y-1 overflow-y-auto" data-refresh-list={tab}>
            {tab === "pages" && changed.map((s, i) => <li key={i} data-refresh-section={s.action}>{s.page} · {s.title}: <span className="text-slate-600">{s.created ? "new notebook" : ACTION[s.action]}{s.ink ? ` (${s.ink} with ink)` : ""}</span></li>)}
            {tab === "ink" && plan.annotations.map((a) => <li key={a.sectionId} data-ink-destination={a.destination}>{a.notebookTitle} · {a.sectionTitle}: {a.ink} piece{a.ink === 1 ? "" : "s"} {a.destination === "stays" ? "stay on the page" : "go to the orphan tray, to place again"}</li>)}
            {tab === "notes" && plan.evidence.map((e) => <li key={e.id} data-evidence-note={e.targetKind}><span className="font-medium">“{e.affectedClaim.slice(0, 140)}”</span> <span className="text-slate-600">— {e.oldCite} changed ({e.summary}); your note stays as you wrote it, flagged to review</span></li>)}
            {tab === "cards" && plan.cards.map((c) => <li key={c.id} data-affected-card={c.id}><span className="font-medium">{c.front}</span> <span className="text-slate-600">— {c.reason}; kept, to review</span></li>)}
          </ul>
          {plan.scanWarnings.length > 0 && <CourseWarnings lines={plan.scanWarnings} />}
        </div>
      )}
      {status && <p role="alert" className="mt-2 text-sm text-amber-800">{status}</p>}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="btn btn-secondary" onClick={onClose} data-autofocus>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={!plan || busy}>Apply changes</button>
      </div>
    </Dialog>
  );
}
