// What a course run made and what it took out (course generation plan, Phases 0.1, 1.1, 2.1): one report
// that the evaluation's metrics (scripts/pipeline-eval.ts), each page's "How this page was made"
// (bridge/pages.ts), the Sources page's dropped quotes and each section's "Not in your sources" line
// all read, so they never disagree. Code only: nothing here asks a model anything.
// Erasable TypeScript only (see lib.ts).

import type { Composed, ConceptWriting, WriteReport } from "./compose.ts";
import type { PipelineUsage } from "./pipeline-tokens.ts";
import { covered, hasAnswer, sourceAnswer, type PracticeAnswers } from "./practice-answers.ts";
import type { PageUnit } from "./pages.ts";

/** What a concept's section should have, in the order a student meets them (docs/developer/10-courses-and-pipeline.md). */
export const ROLES = ["definition", "intuition", "example", "practice"] as const;
export type CoverageRole = (typeof ROLES)[number];

export const ROLE_LABELS: Record<CoverageRole, string> = {
  definition: "a definition",
  intuition: "an intuition",
  example: "a worked example",
  practice: "a problem to practise",
};

/** Where to look for a missing piece: a concept that has one, or another of this concept's sources. */
export interface Lead {
  role: CoverageRole;
  /** A related, parent or earlier concept that has it. */
  concept?: { id: string; label: string };
  /** The piece itself, for the page to show: this concept's own, folded away, or the other concept's. */
  unit?: { id: string; sourceName: string; page?: number };
}

export interface ConceptReport extends ConceptWriting {
  label: string;
  coverage: Record<CoverageRole, boolean>;
  missing: CoverageRole[];
  leads: Lead[];
  /** At 200 words a minute, the section as printed. */
  readingMinutes: number;
}

export interface WeekReport {
  week: number;
  concepts: ConceptReport[];
  /** The week's summary claims the check rejected. */
  rejected: { text: string; why: string }[];
  /** The textbook sections shown with the week (bridge/week-book.ts). */
  book?: { name: string; sections: string[]; pages: number; parts: number }[];
}

export interface SourceReport {
  id: string;
  name: string;
  units: number;
  byKind: Record<string, number>;
  byRole: Record<string, number>;
  /** Quotes and solutions the check against the file dropped, with why (at most MAX_DROPPED). */
  dropped: string[];
  droppedCount: number;
  /** Pages shown as pictures because the maths readings didn't agree. */
  mathsPictures: number[];
  /** Pages read by OCR. */
  ocrPages: number;
  /** Textbook pages skipped as unrelated to the course. */
  skippedPages: number;
  /** Read again this run (false: its breakdown came from the cache). */
  fresh: boolean;
}

export interface GenerationReport {
  version: 1;
  weeks: WeekReport[];
  sources: SourceReport[];
}

export const MAX_DROPPED = 40;
const WPM = 200;

const words = (s: string) => (s.match(/\S+/g) ?? []).length;

/** A solution the page shows: its words, or a picture of the page it is on, its question's included. */
export const solved = (u: PageUnit) => hasAnswer(u.layout ?? u.quote, sourceAnswer(u)) || (!!u.solutionPage && !!(u.slide || (u.solutionPage === u.page && u.image)));

/** A concept's coverage, from its own units (primary concept) and its writing. */
export function coverageOf(units: PageUnit[], writing?: Composed, answers?: Map<string, PracticeAnswers>): Record<CoverageRole, boolean> {
  const own = units;
  const practice = !!writing?.body.some(b=>b.t==="say" && b.origin && b.question && hasAnswer(b.question, b.text)) ||
    own.some(u => (u.kind === "problem" || u.kind === "exercise") && (solved(u) || covered(answers?.get(u.id))));
  const roles = new Set(own.filter((u) => u.kind === "passage").map((u) => u.role));
  return {
    definition: roles.has("definition") || roles.has("theorem"),
    intuition: roles.has("intuition") || roles.has("motivation") || own.some((u) => u.kind === "figure" && !u.visual) || own.some((u) => u.t !== undefined && u.kind === "passage"),
    example: practice || roles.has("worked-example") || !!writing?.body.some((b) => b.t === "example"),
    practice,
  };
}

/** How long the section takes to read: what the writing says and shows, else every passage. */
export function readingMinutes(units: PageUnit[], writing: Composed | undefined, byId: Map<string, PageUnit>): number {
  let n = 0;
  if (writing) {
    for (const b of writing.body) {
      if (b.t === "say" || b.t === "pitfall") n += words(b.text) + words(b.question ?? "");
      else if (b.t === "compare") n += words(b.text) + b.ids.reduce((k, id) => k + words(byId.get(id)?.quote ?? ""), 0);
      else n += words(byId.get(b.id)?.quote ?? "") + words(byId.get(b.id)?.solution ?? "");
    }
    n += writing.recall.reduce((k, r) => k + words(r.q), 0);
  } else n += units.filter((u) => u.kind === "passage").reduce((k, u) => k + words(u.readable ?? u.quote), 0);
  return Math.round((n / WPM) * 10) / 10;
}

/**
 * For each missing role, where to look: a unit of that role among this concept's sources that the
 * page didn't show, else the nearest concept (linked, parent, then what it builds on) that has one.
 */
export function leadsFor(missing: CoverageRole[], o: { own: PageUnit[]; shown: Set<string>; near: { id: string; label: string; units: PageUnit[] }[] }): Lead[] {
  const has = (u: PageUnit, role: CoverageRole) =>
    role === "definition" ? u.kind === "passage" && (u.role === "definition" || u.role === "theorem")
      : role === "intuition" ? u.kind === "passage" && (u.role === "intuition" || u.role === "motivation")
        : role === "example" ? (u.kind === "passage" && u.role === "worked-example") || ((u.kind === "problem" || u.kind === "exercise") && !!u.solution)
          : (u.kind === "problem" || u.kind === "exercise") && solved(u);
  return missing.map((role) => {
    const unit = o.own.find((u) => !o.shown.has(u.id) && has(u, role));
    if (unit) return { role, unit: { id: unit.id, sourceName: unit.sourceName, ...(unit.page ? { page: unit.page } : {}) } };
    for (const c of o.near) {
      const u = c.units.find((u) => u.concepts[0] === c.id && has(u, role));
      if (u) return { role, concept: { id: c.id, label: c.label }, unit: { id: u.id, sourceName: u.sourceName, ...(u.page ? { page: u.page } : {}) } };
    }
    return { role };
  });
}

/** A source's line in the report, from its breakdown. */
export function sourceReport(s: { id: string; name: string }, b: { units: { kind: string; role?: string }[]; dropped?: string[] }, extra: { mathsPictures?: number[]; ocrPages?: number; skippedPages?: number; fresh: boolean }): SourceReport {
  const count = (key: (u: { kind: string; role?: string }) => string | undefined) => {
    const out: Record<string, number> = {};
    for (const u of b.units) {
      const k = key(u);
      if (k) out[k] = (out[k] ?? 0) + 1;
    }
    return out;
  };
  const dropped = b.dropped ?? [];
  return {
    id: s.id,
    name: s.name,
    units: b.units.length,
    byKind: count((u) => u.kind),
    byRole: count((u) => (u.kind === "passage" ? u.role ?? "other" : undefined)),
    dropped: dropped.slice(0, MAX_DROPPED),
    droppedCount: dropped.length,
    mathsPictures: extra.mathsPictures ?? [],
    ocrPages: extra.ocrPages ?? 0,
    skippedPages: extra.skippedPages ?? 0,
    fresh: extra.fresh,
  };
}

/** The numbers an evaluation compares (scripts/pipeline-eval.ts): per concept, then totals. */
export interface Metrics {
  concepts: number;
  written: number;
  /** Share of concepts with each role. */
  coverage: Record<CoverageRole, number>;
  /** Quotes dropped ÷ quotes proposed, over the sources read this run. */
  dropRate: number | null;
  uncited: number;
  rejected: number;
  /** Section rejections ÷ estimated claims. Only the Overview's rejections are known, so omit it here. */
  rejectRate: number | null;
  readingMinutes: { mean: number; outsideTarget: number };
  /** Sources the model wasn't shown (MAX_EVIDENCE) and near-duplicates folded. */
  rest: number;
  folded: number;
}

export function metricsOf(r: GenerationReport): Metrics {
  const cs = r.weeks.flatMap((w) => w.concepts);
  const share = (role: CoverageRole) => (cs.length ? Math.round((cs.filter((c) => c.coverage[role]).length / cs.length) * 100) / 100 : 0);
  const proposed = r.sources.filter((s) => s.fresh).reduce((n, s) => n + s.units + s.droppedCount, 0);
  const dropped = r.sources.filter((s) => s.fresh).reduce((n, s) => n + s.droppedCount, 0);
  const sectionRejected = cs.reduce((n, c) => n + c.rejected.length, 0);
  const claims = cs.reduce((n, c) => n + (c.blocks.say ?? 0) + (c.blocks.pitfall ?? 0) + (c.blocks.compare ?? 0) + c.recall + c.rejected.length, 0);
  const minutes = cs.filter((c) => c.written).map((c) => c.readingMinutes);
  return {
    concepts: cs.length,
    written: cs.filter((c) => c.written).length,
    coverage: Object.fromEntries(ROLES.map((role) => [role, share(role)])) as Record<CoverageRole, number>,
    dropRate: proposed ? Math.round((dropped / proposed) * 1000) / 1000 : null,
    uncited: cs.reduce((n, c) => n + c.uncited.length, 0),
    rejected: sectionRejected + r.weeks.reduce((n, w) => n + w.rejected.length, 0),
    rejectRate: claims ? Math.round((sectionRejected / claims) * 1000) / 1000 : null,
    readingMinutes: {
      mean: minutes.length ? Math.round((minutes.reduce((a, b) => a + b, 0) / minutes.length) * 10) / 10 : 0,
      outsideTarget: minutes.filter((m) => m < 5 || m > 8).length,
    },
    rest: cs.reduce((n, c) => n + c.rest, 0),
    folded: cs.reduce((n, c) => n + c.folded, 0),
  };
}

/** A concept's report from its writing (or none) and its units. */
export function conceptReport(c: { id: string; label: string }, o: {
  writing?: ConceptWriting;
  composed?: Composed;
  practiceAnswers?: Map<string, PracticeAnswers>;
  units: PageUnit[];
  byId: Map<string, PageUnit>;
  near: { id: string; label: string; units: PageUnit[] }[];
}): ConceptReport {
  const own = o.units.filter((u) => u.concepts[0] === c.id);
  const coverage = coverageOf(own, o.composed, o.practiceAnswers);
  // Pages read as originals aren't sorted into definitions, examples and so on, so nothing can be
  // said to be missing from them.
  const missing = own.some((u) => u.visual) || o.composed?.sharedExcerpt ? [] : ROLES.filter((r) => !coverage[r]);
  const shown = new Set<string>();
  for (const b of o.composed?.body ?? []) {
    if (b.t === "show" || b.t === "example") shown.add(b.id);
    if (b.t === "compare") b.ids.forEach((id) => shown.add(id));
  }
  const w: ConceptWriting = o.writing ?? { concept: c.id, written: false, reason: "writing is turned off", sources: 0, rest: 0, problems: own.filter((u) => u.kind === "problem").length, folded: 0, blocks: {}, recall: 0, uncited: [], rejected: [], cached: false };
  return {
    ...w,
    label: c.label,
    coverage,
    missing,
    leads: leadsFor(missing, { own, shown, near: o.near }),
    readingMinutes: readingMinutes(own, o.composed, o.byId),
  };
}

/** The week's top-of-page rejections, from the week's cached or fresh writing. */
export const weekRejected = (report?: WriteReport) => report?.rejected ?? [];

function totalTokens(usage?: PipelineUsage) {
  if (!usage || usage.reported !== usage.calls || usage.cacheAmbiguous) return null;
  const total = usage.input + usage.output;
  return [usage.calls, usage.input, usage.output, total].every(n => Number.isSafeInteger(n) && n >= 0) ? total : null;
}

// Review the rendered pages first. Structural coverage by itself cannot establish correctness.
export function scoreCoverage(report: GenerationReport, usage: PipelineUsage, reviewed: unknown) {
  if (!Array.isArray(reviewed) || !reviewed.every(id => typeof id === "string")) throw new Error("Expected a JSON array of reviewed concept IDs.");
  const rows = report.weeks.flatMap(w => w.concepts);
  const correct = [...new Set<string>(reviewed)];
  for (const id of correct) {
    const row = rows.find(c => c.concept === id);
    if (!row || !(row.sources || row.written || Object.values(row.coverage).some(Boolean)))
      throw new Error("Missing evidence for " + id);
  }
  const tokens = totalTokens(usage);
  return { correct, concepts: rows.length, calls: usage.calls, reported: usage.reported,
    tokens, tokensPerCorrectConcept: tokens !== null && correct.length ? Math.round(tokens / correct.length) : null };
}

/** What an evaluation writes (scripts/pipeline-eval.ts metrics.json). Older runs lack request metadata. */
export interface EvalMetrics {
  course?: string;
  weeksToRender?: number[];
  only?: string;
  deferredWeeks?: number[];
  failed?: { id: string; error: string }[];
  staleWeeks?: number[];
  teaching?: string;
  model?: string;
  effort?: string;
  elapsedMs?: number;
  tokenUsage?: PipelineUsage;
  step: string;
  at: string;
  /** The writer's family (claude, codex): the judge is another (bridge/judge.ts). */
  agent?: string;
  metrics: Metrics;
  report: GenerationReport;
  /** Every model call: its label, phase and seconds (cache hits make none). */
  calls?: { label: string; phase?: string; seconds: number }[];
}

// An empty or deferred week may have no WeekReport at all. Use the original
// selection when available so losing a whole week is visible.
function scopeOf(run: EvalMetrics) {
  const inferred = [...run.report.weeks.map(w => w.week), ...(run.deferredWeeks ?? [])];
  return [...new Set(run.weeksToRender ?? inferred)].sort((x, y) => x - y);
}

function resources(run: EvalMetrics) {
  const u = run.tokenUsage;
  const calls = u?.calls ?? run.calls?.length ?? null;
  // Older timing logs only recorded successes. Count every metered invocation.
  let seconds = run.calls && run.calls.length === calls ? run.calls.reduce((n, c) => n + c.seconds, 0) : null;
  // Bridge results have no CLI timings. The meter times only reported, phased calls.
  if (seconds === null && u?.phaseMs && u.reported === calls) {
    const phases = Object.keys(u.phaseMs) as (keyof typeof u.phases)[];
    if (phases.reduce((n, phase) => n + (u.phases[phase]?.calls ?? 0), 0) === calls)
      seconds = Object.values(u.phaseMs).reduce((n, ms) => n + ms, 0) / 1000;
  }
  return {
    calls,
    elapsedSeconds: run.elapsedMs === undefined ? null : Math.round(run.elapsedMs / 100) / 10,
    modelSeconds: seconds === null ? null : Math.round(seconds * 10) / 10,
    reported: u?.reported ?? null,
    tokens: totalTokens(u),
  };
}

// Compare a fixed set of weeks. Run-level costs can't be attributed to a subset.
export function compareMetrics(a: EvalMetrics, b: EvalMetrics, weights?: Record<string, number>, weeks?: number[]) {
  if (a.course && b.course && a.course.toLowerCase() !== b.course.toLowerCase())
    throw new Error(`Different courses (${a.course} and ${b.course}). Compare two runs of one course.`);
  if (a.step !== b.step) throw new Error(`Different steps (${a.step} and ${b.step}). Compare two runs of the same step.`);
  if (a.only !== b.only && !weeks) throw new Error("Different source selections. Use the same --only filter or specify shared --weeks.");
  const left = scopeOf(a);
  const right = scopeOf(b);
  const issues: string[] = [];
  const lines: string[] = [];
  const shared = left.filter(w => right.includes(w));
  const subset = shared.length !== left.length || shared.length !== right.length;
  if (!weeks && subset) {
    issues.push(`Different week selections (${left.join(",") || "none"} → ${right.join(",") || "none"}). ` +
      (shared.length ? `Comparing shared weeks only. Pass --weeks ${shared.join(",")} if intentional.` : "Render the same weeks."));
  }
  const selected = weeks ?? shared;
  if (weeks?.some(w => !shared.includes(w)))
    throw new Error(`Choose weeks present in both runs. Shared weeks: ${shared.join(",") || "none"}.`);
  const project = (run: EvalMetrics, side: string) => {
    const included = run.report.weeks.filter(w => selected.includes(w.week));
    const concepts = included.flatMap(w => w.concepts);
    const rows = new Map(concepts.map(c => [c.concept, c]));
    if (rows.size !== concepts.length) throw new Error(`Duplicate concept IDs in the ${side} report. Check the course tree.`);
    const absent = selected.filter(n => !included.some(w => w.week === n && w.concepts.length));
    if (absent.length) issues.push(`${side} has no Lesson concepts for weeks ${absent.join(",")}. Check the saved sources and render again.`);
    const stale = run.staleWeeks?.filter(n => selected.includes(n));
    if (stale?.length) issues.push(`${side} used older writing for weeks ${stale.join(",")}. Render those weeks again.`);
    if (run.failed?.length) issues.push(`${side} failed on ${run.failed.map(f => f.id).join(", ")}. Check the run's failed sources.`);
    return { rows, metrics: metricsOf({ ...run.report, weeks: included }), usage: resources(run) };
  };
  const before = project(a, "Baseline");
  const after = project(b, "Candidate");
  if (!selected.length && !issues.length) issues.push("No Lesson weeks found. Render a week before comparing.");
  const am = before.metrics;
  const bm = after.metrics;
  const added = [...after.rows.values()].filter(c => !before.rows.has(c.concept));
  const removed = [...before.rows.values()].filter(c => !after.rows.has(c.concept));
  const sameConcepts = !added.length && !removed.length;
  const full = !subset && selected.length === left.length && a.only === b.only;
  const num = (label: string, x: number | null, y: number | null, better?: "up" | "down", pct = false) => {
    const f = (v: number | null) => v === null ? "n/a" : pct ? `${Math.round(v * 1000) / 10}%` : String(v);
    const mark = !better || x === null || y === null || x === y ? " " : (y > x) === (better === "up") ? "+" : "−";
    lines.push(`${mark} ${label.padEnd(26)} ${f(x).padStart(8)} → ${f(y).padStart(8)}`);
  };
  if (selected.length) {
    lines.push(`  Weeks ${selected.join(",")} · ${am.concepts - removed.length} shared concepts · ${removed.length} missing · ${added.length} added`);
    for (const c of added) lines.push(`  Added ${c.concept} ${c.label}`);
    num("concepts reported", am.concepts, bm.concepts);
    num("concepts written", am.written, bm.written, "up");
    const cached = (rows: Map<string, ConceptReport>) => [...rows.values()].filter(c => c.cached).length;
    num("cached concepts", cached(before.rows), cached(after.rows));
    const fewer = sameConcepts ? "down" : undefined;
    for (const role of ROLES) num(`with ${ROLE_LABELS[role]}`, am.concepts ? am.coverage[role] : null, bm.concepts ? bm.coverage[role] : null, sameConcepts ? "up" : undefined, true);
    num("claims rejected", am.rejected, bm.rejected, fewer);
    num("section rejection rate", am.rejectRate, bm.rejectRate, fewer, true);
    num("sentences uncited", am.uncited, bm.uncited, fewer);
    num("mean reading minutes", am.written ? am.readingMinutes.mean : null, bm.written ? bm.readingMinutes.mean : null);
    num("outside 5–8 minutes", am.readingMinutes.outsideTarget, bm.readingMinutes.outsideTarget, fewer);
  }
  lines.push(full ? "  Whole run" : "  Whole run (includes work outside the selected weeks)");
  const lower = full && sameConcepts ? "down" : undefined;
  num("quotes dropped", am.dropRate, bm.dropRate, lower, true);
  const x = before.usage, y = after.usage;
  num("elapsed seconds", x.elapsedSeconds, y.elapsedSeconds, lower);
  num("model calls", x.calls, y.calls, lower);
  num("summed call seconds", x.modelSeconds, y.modelSeconds, lower);
  num("calls reporting usage", x.reported, y.reported);
  num("input + output tokens", x.tokens, y.tokens, lower);
  if (x.tokens === null || y.tokens === null) lines.push("  n/a for tokens means missing, incomplete or ambiguous usage.");

  const worse: { concept: string; line: string }[] = [];
  for (const p of before.rows.values()) {
    const id = p.concept;
    const add = (line: string) => worse.push({ concept: id, line: `${id} ${p.label}: ${line}${weights?.[id] ? ` [struggle ${weights[id]}]` : ""}` });
    const c = after.rows.get(id);
    if (!c) {
      add(`missing from candidate${p.written ? " (previously written)" : ""}`);
      continue;
    }
    if (c.label !== p.label) lines.push(`  Check ${id} changed title: ${p.label} → ${c.label}`);
    const lost = ROLES.filter(r => p.coverage[r] && !c.coverage[r]);
    if (lost.length) add(`lost ${lost.map(r => ROLE_LABELS[r]).join(", ")}`);
    if (p.written && !c.written) add(`no longer written (${c.reason ?? "reason unavailable"})`);
    const rejected = c.rejected.length - p.rejected.length;
    if (rejected > 0) add(`${rejected} more claim${rejected === 1 ? "" : "s"} rejected`);
    if (c.uncited.length > p.uncited.length) add(`uncited sentences ${p.uncited.length} → ${c.uncited.length}`);
    const inTarget = (m: number) => m >= 5 && m <= 8;
    if (p.written && c.written && inTarget(p.readingMinutes) && !inTarget(c.readingMinutes)) add(`reading time ${p.readingMinutes} → ${c.readingMinutes} min`);
  }
  if (weights) worse.sort((x, y) => (weights[y.concept] ?? 0) - (weights[x.concept] ?? 0));
  return {
    lines, issues, worse: worse.map(w => w.line), weeks: selected,
    concepts: { before: [...before.rows.keys()], after: [...after.rows.keys()] },
    baseline: { course: a.course, step: a.step, weeks: left, metrics: am, usage: x },
    candidate: { course: b.course, step: b.step, weeks: right, metrics: bm, usage: y },
  };
}
