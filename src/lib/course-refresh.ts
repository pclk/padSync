import { storeInk } from "./handwriting";
import { db } from "./db";
import { courseNotes, recordFlags, traceChangedEvidence, type EvidenceReviewFlag } from "./evidence-diff";
import { patchCourse, planPage, writePagePlan, type ApplySummary, type PageChange, type PagePlan, type PipelineResult } from "./pipeline";
import { courseNotebooks, courseSources } from "./sources";
import { markReopened } from "./study";
import { logEvent, putEntities } from "./store";
import type { CardEntity, FolderEntity, ProcessedInfo, SourceEntity } from "./types";

// Refreshing an annotated course (FT-022): what a finished pipeline job would change, worked out
// without writing — pages added, updated (their pads and ink stay), sent to the orphan tray or
// removed; where the ink on them ends up; the cards resting on what changed; why files a partial
// scan couldn't see were left alone (PS-031). Cancel writes nothing. Apply works the plan out again
// and writes it only if it's still the plan shown; otherwise it hands back the new one to look at.

export interface InkDestination { notebookTitle: string; sectionTitle: string; sectionId: string; ink: number; destination: "stays" | "orphan-tray" }
export interface AffectedCard { id: string; front: string; reason: string }

export interface CourseRefreshPlan {
  courseId: string;
  jobId: string;
  step: PipelineResult["step"];
  pages: PagePlan[];
  sources: { id: string; name: string; state: "processed" | "failed"; error?: string }[];
  annotations: InkDestination[];
  cards: AffectedCard[];
  scanWarnings: string[];
  /** Your notes resting on passages that say something different now (FT-030): flagged for review, never changed. */
  evidence: EvidenceReviewFlag[];
  /** Nothing existing changes: no updated or orphaned page, no affected card. */
  touchesExisting: boolean;
  alreadyApplied: boolean;
}

/** The plan without its rows' clocks: what the preview showed, to compare before applying. A row it
 *  would create gets a new id each time it's planned, so it compares by what it is, not its id. */
export const planSignature = (p: CourseRefreshPlan) => JSON.stringify({
  pages: p.pages.map((pg) => ({ doc: pg.doc, change: { ...pg.change, notebookId: undefined }, sections: pg.sections.map(({ sectionId: _id, ...s }) => (void _id, s)), writes: pg.writes.map((w) => (w.hlc ? [w.id, w.deleted] : [w.kind, "new", w.deleted])) })),
  sources: p.sources, annotations: p.annotations, cards: p.cards,
  evidence: p.evidence.map((e) => [e.targetId, e.affectedClaim, e.oldPassage, e.newPassage]),
});

/** What applying `r` would do, read only. */
export async function planCourseRefresh(courseId: string, jobId: string, r: PipelineResult, now = Date.now()): Promise<CourseRefreshPlan> {
  const course = (await db.entities.get(courseId)) as FolderEntity | undefined;
  const alreadyApplied = !!course?.data.course?.applied?.includes(jobId);
  const pages: PagePlan[] = [];
  if (!alreadyApplied) for (const page of r.pages) { const p = await planPage(courseId, page, now, r.picturesFrom ?? jobId); if (p) pages.push(p); }
  const rows = new Map((await courseSources(courseId)).map((s) => [s.id, s]));
  const sources: CourseRefreshPlan["sources"] = [];
  for (const p of r.processed) { const s = rows.get(p.id); if (s && s.data.fingerprint === p.fingerprint) sources.push({ id: s.id, name: s.data.name, state: "processed" }); }
  for (const f of r.failed) { const s = rows.get(f.id); if (s) sources.push({ id: s.id, name: s.data.name, state: "failed", error: f.error }); }

  // The ink on pages that change: it stays with an updated page; an orphaned page takes it to the tray.
  const annotations: InkDestination[] = pages.flatMap((p) => p.sections.filter((s) => s.ink > 0 && (s.action === "update" || s.action === "orphan"))
    .map((s) => ({ notebookTitle: p.title, sectionTitle: s.title, sectionId: s.sectionId!, ink: s.ink, destination: s.action === "orphan" ? "orphan-tray" as const : "stays" as const })));

  // Cards resting on a changed concept, or quoting a source processed again (it had been before).
  const changedConcepts = new Map<string, string>();
  for (const p of pages) if (!p.activityOnly) for (const s of p.sections) if (s.action === "update" || s.action === "orphan" || s.action === "delete") changedConcepts.set(s.concept, s.action === "update" ? "its page section changed" : "its page section left the page");
  const reprocessed = new Set(r.processed.filter((p) => rows.get(p.id)?.data.processed && rows.get(p.id)!.data.processed!.fingerprint !== p.fingerprint).map((p) => p.id));
  const nbIds = new Set([courseId, ...(await courseNotebooks(courseId)).map((n) => n.id)]);
  const cards = ((await db.entities.where("kind").equals("card").toArray()) as CardEntity[])
    .filter((c) => !c.deleted && nbIds.has(c.notebookId))
    .flatMap((c): AffectedCard[] => {
      const bySource = c.data.source?.anchor && "sourceId" in c.data.source.anchor && c.data.source.anchor.sourceId && reprocessed.has(c.data.source.anchor.sourceId);
      const byConcept = c.data.concept ? changedConcepts.get(c.data.concept) : undefined;
      if (!bySource && !byConcept) return [];
      return [{ id: c.id, front: c.data.front.slice(0, 140), reason: bySource ? `its source, ${rows.get((c.data.source!.anchor as { sourceId: string }).sourceId)?.data.name ?? "a file"}, changed` : `${c.data.concept}: ${byConcept}` }];
    });

  const evidence = !alreadyApplied && r.changedPassages?.length ? traceChangedEvidence(r.changedPassages, await courseNotes(courseId), now) : [];
  const touchesExisting = pages.some((p) => p.change.updated || p.change.orphaned || p.change.removed) || cards.length > 0 || evidence.length > 0;
  return { courseId, jobId, step: r.step, pages, sources, annotations, cards, scanWarnings: [...r.warnings], evidence, touchesExisting, alreadyApplied };
}

export class StalePlan extends Error {
  constructor(readonly plan: CourseRefreshPlan) { super("The course changed since the preview: look at the new one."); }
}

/** Applies the plan shown, after checking it's still the plan (else StalePlan with the new one). */
export async function applyCourseRefresh(shown: CourseRefreshPlan, r: PipelineResult, now = Date.now()): Promise<ApplySummary> {
  const plan = await planCourseRefresh(shown.courseId, shown.jobId, r, now);
  if (plan.alreadyApplied) return { processed: 0, failed: 0, pages: [], alreadyApplied: true };
  if (planSignature(plan) !== planSignature(shown)) throw new StalePlan(plan);
  const pages: PageChange[] = [];
  for (const p of plan.pages) pages.push(await writePagePlan(plan.courseId, p));
  const rows = new Map((await courseSources(plan.courseId)).map((s) => [s.id, s]));
  const marks: SourceEntity[] = [];
  for (const s of plan.sources) {
    const row = rows.get(s.id);
    if (!row) continue;
    const item = r.processed.find((p) => p.id === s.id);
    const fp = item?.fingerprint;
    if (s.state === "processed" && fp) {
      const processed = processedInfo(fp, now, r.report?.sources.find(x=>x.id===s.id));
      // Keep a partially read book in the file picker. The selection excludes
      // completed ranges from both manual and scheduled jobs until edited.
      if (item.parts?.length) processed.parts = item.parts;
      marks.push({ ...row, data: { ...row.data, state: processed.parts ? "changed" : "processed", processed, error: undefined } });
    } else {
      marks.push({ ...row, data: { ...row.data, state: "failed", error: s.error } });
    }
  }
  await putEntities(marks);
  if (r.inkReviews?.length) await storeInk(plan.courseId,r.inkReviews,[...rows.values()]);
  await recordFlags(plan.courseId, plan.evidence);
  const fresh = plan.sources.filter((s) => s.state === "processed").map((s) => s.name);
  if (r.step === "process" && fresh.length && r.touched.length) await markReopened(plan.courseId, r.touched, fresh.slice(0, 3).join(", ") + (fresh.length > 3 ? ", …" : ""), now);
  await patchCourse(plan.courseId, (c) => ({
    ...c,
    applied: [...(c.applied ?? []), plan.jobId].slice(-20),
    ...(r.stats ? { stats: r.stats } : {}),
    ...(r.assessments ? { assessments: r.assessments.slice(0, 50).map(({ key, title, kind, start }) => ({ key, title, kind, start })) } : {}),
  }));
  await logEvent(plan.courseId, null, "pipeline_apply", { job: plan.jobId, step: r.step, processed: r.processed.length, failed: r.failed.length, pages: pages.length, touched: r.touched.length, affectedCards: plan.cards.length });
  return { processed: fresh.length, failed: plan.sources.filter((s) => s.state === "failed").length, pages, alreadyApplied: false };
}

/** A processed source's line: when, and what the check against the file took out (plan 1.3). */
export function processedInfo(fingerprint: string, at: number, rep?: NonNullable<PipelineResult["report"]>["sources"][number]): ProcessedInfo {
  if (!rep) return { fingerprint, at };
  return {
    fingerprint, at, units: rep.units,
    ...(rep.droppedCount ? { dropped: rep.dropped.slice(0, 40).map((d) => d.slice(0, 300)), droppedCount: rep.droppedCount } : {}),
    ...(rep.mathsPictures.length ? { mathsPictures: rep.mathsPictures.slice(0, 200) } : {}),
    ...(rep.ocrPages ? { ocrPages: rep.ocrPages } : {}),
    ...(rep.skippedPages ? { skippedPages: rep.skippedPages } : {}),
  };
}
