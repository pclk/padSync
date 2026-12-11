import type { CourseConcept, StudyData } from "./types";

// What the study partner should know about a student before it speaks (study.md's "Concept
// Context"): how well they hold the concept now, which of its prerequisites are shaky, and what's
// still open. Pure and database-free, so the iPad's Swift port (PadModel/Priority.swift) builds the
// same block from its own store, and src/lib/priority.ts and daily-session.ts share the mastery rules.
//
// Read-only for the model: it decides where to start (a quick check of the foundations, or straight
// into the student's own explanation); nothing here is a state machine.

/** Mastery at or above this is "solid": the student explains it themselves; below, check foundations first. */
export const SOLID = 0.65;

export type ConceptStatus = "cold" | "low" | "solid";

/** A concept's mastery and, when known, what it is made of. */
export interface ConceptMastery {
  mastery: number | null;
  /** Mean FSRS recall of its cards' prompts now (src/lib/priority.ts mastery), null without cards. */
  fsrsRecall?: number | null;
  /** The dialogues' verdict (dialogueMastery), null if never discussed. */
  dialogueMastery?: number | null;
}

export interface WeakPrereq {
  id: string;
  label: string;
  mastery: number | null;
  openGapCount: number;
}

export interface ConceptContextSummary {
  conceptId: string;
  label: string;
  mastery: number | null;
  fsrsRecall: number | null;
  dialogueMastery: number | null;
  status: ConceptStatus;
  weakPrereqs: WeakPrereq[];
  /** The concept's open gaps (StudyData.gaps without closedAt), in record order. */
  openGaps: string[];
}

export const statusOf = (m: number | null): ConceptStatus => (m === null ? "cold" : m < SOLID ? "low" : "solid");

const openOf = <T extends { closedAt?: number }>(xs: T[] | undefined) => (xs ?? []).filter((x) => !x.closedAt);

/** 0–1 from the dialogues: satisfied (yours and the AI's), recited, fewer open gaps; null if never discussed. */
export function dialogueMastery(d: StudyData | undefined | null): number | null {
  if (!d || (!d.phases?.recite && !d.phases?.review && !d.satisfied?.user)) return null;
  let m = 0.3;
  if (d.satisfied?.user) m += 0.3;
  if (d.satisfied?.ai) m += 0.3;
  if (d.phases?.review) m += 0.1;
  m -= 0.15 * openOf(d.gaps).length;
  return Math.max(0, Math.min(1, m));
}

/** Cards say what you recall; the dialogues, whether you could explain it (priority.ts's blend). */
export function blendMastery(recall: number | null | undefined, said: number | null): number | null {
  if (recall !== null && recall !== undefined && said !== null) return 0.6 * recall + 0.4 * said;
  return recall ?? said;
}

/** The week a concept is first taught: its own, or its nearest ancestor's. */
export function weekOf(id: string, byId: Map<string, CourseConcept>): number | undefined {
  for (let c = byId.get(id), seen = new Set<string>(); c && !seen.has(c.id); c = c.parent ? byId.get(c.parent) : undefined) {
    seen.add(c.id);
    if (typeof c.week === "number") return c.week;
  }
  return undefined;
}

const MAX_PREREQS = 4;

type StudyMap = Map<string, StudyData> | Record<string, StudyData | undefined>;
const lookup = (m: StudyMap, id: string) => (m instanceof Map ? m.get(id) : m[id]);

/**
 * The student's standing on one concept and its foundations. Prerequisites are its parent and any
 * related concept taught in an earlier week; one is weak when its mastery is unknown or below
 * SOLID, or it has open gaps. `masteryFn` gives a concept's mastery (a number, or its parts).
 */
export function getConceptContextSummary(
  conceptId: string,
  concepts: CourseConcept[],
  studyMap: StudyMap,
  masteryFn: (id: string) => number | null | ConceptMastery,
): ConceptContextSummary {
  const byId = new Map(concepts.map((c) => [c.id, c]));
  const target = byId.get(conceptId);
  const parts = (id: string): ConceptMastery => {
    const m = masteryFn(id);
    return typeof m === "object" && m !== null ? m : { mastery: m };
  };
  const own = parts(conceptId);
  const candidates: string[] = [];
  if (target?.parent && byId.has(target.parent)) candidates.push(target.parent);
  const week = weekOf(conceptId, byId);
  for (const r of target?.related ?? []) {
    const w = weekOf(r, byId);
    if (week !== undefined && w !== undefined && w < week && byId.has(r) && r !== conceptId && !candidates.includes(r)) candidates.push(r);
  }
  const weakPrereqs: WeakPrereq[] = [];
  for (const id of candidates) {
    const mastery = parts(id).mastery;
    const openGapCount = openOf(lookup(studyMap, id)?.gaps).length;
    if (mastery === null || mastery < SOLID || openGapCount > 0) weakPrereqs.push({ id, label: byId.get(id)!.label, mastery, openGapCount });
    if (weakPrereqs.length >= MAX_PREREQS) break;
  }
  return {
    conceptId,
    label: target?.label ?? conceptId,
    mastery: own.mastery,
    fsrsRecall: own.fsrsRecall ?? null,
    dialogueMastery: own.dialogueMastery ?? null,
    status: statusOf(own.mastery),
    weakPrereqs,
    openGaps: openOf(lookup(studyMap, conceptId)?.gaps).map((g) => g.text),
  };
}

/**
 * Mastery from what's in hand: the card recall map (priority.ts mastery, by concept) blended with
 * each concept's dialogue record. What study.md and the daily plan use.
 */
export function masteryFrom(studyMap: StudyMap, recall: Record<string, number> = {}) {
  return (id: string): ConceptMastery => {
    const fsrsRecall = Object.hasOwn(recall, id) ? recall[id] : null;
    const said = dialogueMastery(lookup(studyMap, id));
    return { mastery: blendMastery(fsrsRecall, said), fsrsRecall, dialogueMastery: said };
  };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;

/** The summary as study.md's read-only block. */
export function conceptContextBlock(s: ConceptContextSummary): string {
  const parts: string[] = [];
  if (s.fsrsRecall !== null) parts.push(`cards ${pct(s.fsrsRecall)}`);
  if (s.dialogueMastery !== null) parts.push(`dialogues ${pct(s.dialogueMastery)}`);
  const standing = s.mastery === null
    ? "cold (no cards or dialogues on it yet)"
    : `${s.status}, mastery ${pct(s.mastery)}${parts.length ? ` (${parts.join(", ")})` : ""}`;
  const prereq = (p: WeakPrereq) => {
    const bits = [p.mastery === null ? "not studied yet" : `mastery ${pct(p.mastery)}`];
    if (p.openGapCount) bits.push(`${p.openGapCount} open gap${p.openGapCount === 1 ? "" : "s"}`);
    return `${p.id} ${p.label} (${bits.join(", ")})`;
  };
  return [
    "## Concept Context",
    "Read-only, for you: where this student stands now. Use it to choose where to start; don't read it out.",
    `- This concept: ${standing}`,
    `- Weak prerequisites: ${s.weakPrereqs.length ? s.weakPrereqs.map(prereq).join("; ") : "none known"}`,
    `- Open gaps on it: ${s.openGaps.length ? `${s.openGaps.length} (listed under Open gaps)` : "none"}`,
  ].join("\n");
}
