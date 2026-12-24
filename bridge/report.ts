// What a course run made and what it took out (course generation plan, Phases 0.1, 1.1, 2.1): one report
// that the evaluation's metrics (scripts/pipeline-eval.ts), each page's "How this page was made"
// (bridge/pages.ts), the Sources page's dropped quotes and each section's "Not in your sources" line
// all read, so they never disagree. Code only: nothing here asks a model anything.
// Erasable TypeScript only (see lib.ts).

import type { Composed, ConceptWriting, WriteReport } from "./compose.ts";
import type { PipelineUsage } from "./pipeline-tokens.ts";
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

/** A concept's coverage, from its own units (primary concept) and its writing. */
export function coverageOf(units: PageUnit[], writing?: Composed): Record<CoverageRole, boolean> {
  const own = units;
  const practice = !!writing?.body.some(b=>b.t==="say" && b.origin && b.question);
  const roles = new Set(own.filter((u) => u.kind === "passage").map((u) => u.role));
  return {
    definition: roles.has("definition") || roles.has("theorem"),
    intuition: roles.has("intuition") || roles.has("motivation") || own.some((u) => u.kind === "figure" && !u.visual) || own.some((u) => u.t !== undefined && u.kind === "passage"),
    example: practice || roles.has("worked-example") || !!writing?.body.some((b) => b.t === "example") || own.some((u) => (u.kind === "problem" || u.kind === "exercise") && !!u.solution),
    practice: practice || own.some((u) => u.kind === "problem" || u.kind === "exercise"),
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
          : u.kind === "problem" || u.kind === "exercise";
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
  dropRate: number;
  uncited: number;
  rejected: number;
  /** Rejected ÷ claims written (claims = blocks with text + recall + Overview fields; an estimate). */
  rejectRate: number;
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
  const rejected = cs.reduce((n, c) => n + c.rejected.length, 0) + r.weeks.reduce((n, w) => n + w.rejected.length, 0);
  const claims = cs.reduce((n, c) => n + (c.blocks.say ?? 0) + (c.blocks.pitfall ?? 0) + (c.blocks.compare ?? 0) + c.recall + c.rejected.length, 0);
  const minutes = cs.filter((c) => c.written).map((c) => c.readingMinutes);
  return {
    concepts: cs.length,
    written: cs.filter((c) => c.written).length,
    coverage: Object.fromEntries(ROLES.map((role) => [role, share(role)])) as Record<CoverageRole, number>,
    dropRate: proposed ? Math.round((dropped / proposed) * 1000) / 1000 : 0,
    uncited: cs.reduce((n, c) => n + c.uncited.length, 0),
    rejected,
    rejectRate: claims ? Math.round((rejected / claims) * 1000) / 1000 : 0,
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
  units: PageUnit[];
  byId: Map<string, PageUnit>;
  near: { id: string; label: string; units: PageUnit[] }[];
}): ConceptReport {
  const own = o.units.filter((u) => u.concepts[0] === c.id);
  const coverage = coverageOf(own, o.composed);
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

/** What an evaluation writes (scripts/pipeline-eval.ts metrics.json). */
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
  const tokens = usage.input + usage.output;
  const complete = usage.reported === usage.calls && Number.isSafeInteger(tokens);
  return { correct, concepts: rows.length, calls: usage.calls, reported: usage.reported,
    tokens: complete ? tokens : null,
    tokensPerCorrectConcept: complete && correct.length ? Math.round(tokens / correct.length) : null };
}

export interface EvalMetrics {
  tokenUsage?: PipelineUsage;
  step: string;
  at: string;
  /** The writer's family (claude, codex): the judge is another (bridge/judge.ts). */
  agent?: string;
  metrics: Metrics;
  report: GenerationReport;
  /** Every model call: its label, phase and seconds (cache hits make none). */
  calls: { label: string; phase?: string; seconds: number }[];
}

/**
 * Two evaluations side by side: each metric's change, then the concepts that got worse (a role
 * lost, more claims rejected, reading time leaving the 5–8 minute target). Lines of text, for the
 * terminal.
 */
export function compareMetrics(a: EvalMetrics, b: EvalMetrics, weights?: Record<string, number>): { lines: string[]; worse: string[] } {
  const lines: string[] = [];
  const num = (label: string, x: number, y: number, better: "up" | "down", pct = false) => {
    const f = (v: number) => (pct ? `${Math.round(v * 1000) / 10}%` : String(v));
    const d = Math.round((y - x) * 1000) / 1000;
    const mark = d === 0 ? " " : (d > 0) === (better === "up") ? "+" : "−";
    lines.push(`${mark} ${label.padEnd(26)} ${f(x).padStart(8)} → ${f(y).padStart(8)}`);
  };
  if (a.tokenUsage && b.tokenUsage && [a.tokenUsage, b.tokenUsage].every(u => u.calls === u.reported))
    num("input + output tokens", a.tokenUsage.input + a.tokenUsage.output, b.tokenUsage.input + b.tokenUsage.output, "down");
  num("concepts written", a.metrics.written, b.metrics.written, "up");
  for (const role of ROLES) num(`with ${ROLE_LABELS[role]}`, a.metrics.coverage[role], b.metrics.coverage[role], "up", true);
  num("quotes dropped", a.metrics.dropRate, b.metrics.dropRate, "down", true);
  num("claims rejected", a.metrics.rejectRate, b.metrics.rejectRate, "down", true);
  num("sentences uncited", a.metrics.uncited, b.metrics.uncited, "down");
  num("mean reading minutes", a.metrics.readingMinutes.mean, b.metrics.readingMinutes.mean, "up");
  num("outside 5–8 minutes", a.metrics.readingMinutes.outsideTarget, b.metrics.readingMinutes.outsideTarget, "down");
  num("model calls", a.calls.length, b.calls.length, "down");
  num("model minutes", Math.round(a.calls.reduce((n, c) => n + c.seconds, 0) / 6) / 10, Math.round(b.calls.reduce((n, c) => n + c.seconds, 0) / 6) / 10, "down");
  const worse: { concept: string; line: string }[] = [];
  const before = new Map(a.report.weeks.flatMap((w) => w.concepts).map((c) => [c.concept, c]));
  for (const c of b.report.weeks.flatMap((w) => w.concepts)) {
    const p = before.get(c.concept);
    if (!p) continue;
    const lost = ROLES.filter((r) => p.coverage[r] && !c.coverage[r]);
    const add = (line: string) => worse.push({ concept: c.concept, line: `${c.concept} ${c.label}: ${line}${weights?.[c.concept] ? ` [struggle ${weights[c.concept]}]` : ""}` });
    if (lost.length) add(`lost ${lost.map((r) => ROLE_LABELS[r]).join(", ")}`);
    if (p.written && !c.written) add(`no longer written (${c.reason ?? "?"})`);
    if (c.rejected.length > p.rejected.length) add(`${c.rejected.length - p.rejected.length} more claim${c.rejected.length - p.rejected.length === 1 ? "" : "s"} rejected`);
    const inTarget = (m: number) => m >= 5 && m <= 8;
    if (inTarget(p.readingMinutes) && !inTarget(c.readingMinutes)) add(`reading time ${p.readingMinutes} → ${c.readingMinutes} min`);
  }
  // With a course's struggle signal (plan 4.2), the concepts students found hardest come first.
  if (weights) worse.sort((x, y) => (weights[y.concept] ?? 0) - (weights[x.concept] ?? 0));
  return { lines, worse: worse.map((w) => w.line) };
}
