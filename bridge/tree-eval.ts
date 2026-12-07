// How good a proposed concept tree is (docs/course-generation-plan.md 0.3): against a tree a person wrote for
// the course, and across repeated proposals. The tree decides what everything else is filed under,
// and its ids never change once approved, so this is checked before the recipe is trusted.
// Labels are matched by their words (a person reviews what didn't match); code only.
// Erasable TypeScript only (see lib.ts).

import type { Concept } from "./pipeline.ts";

const STOP = new Set(["and", "of", "the", "a", "an", "in", "on", "to", "for", "with", "its", "their", "vs", "versus"]);

/** A label's words, lower-case, without small words or plurals. */
export function words(label: string): Set<string> {
  return new Set(label.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").filter((w) => w && !STOP.has(w)).map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w)));
}

const jaccard = (a: Set<string>, b: Set<string>) => {
  if (!a.size && !b.size) return 1;
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n / (a.size + b.size - n);
};

/** Pairs of reference and proposed concepts whose labels match best, each used once (greedy, best first). */
export function matchConcepts(reference: Concept[], proposed: Concept[], min = 0.5): [Concept, Concept][] {
  const pairs: [number, Concept, Concept][] = [];
  for (const r of reference) for (const p of proposed) {
    const s = jaccard(words(r.label), words(p.label));
    if (s >= min) pairs.push([s, r, p]);
  }
  pairs.sort((x, y) => y[0] - x[0]);
  const usedR = new Set<string>();
  const usedP = new Set<string>();
  const out: [Concept, Concept][] = [];
  for (const [, r, p] of pairs) {
    if (usedR.has(r.id) || usedP.has(p.id)) continue;
    usedR.add(r.id);
    usedP.add(p.id);
    out.push([r, p]);
  }
  return out;
}

/** A concept's week: its own, else its nearest ancestor's. */
function weekOf(c: Concept, byId: Map<string, Concept>) {
  for (let x: Concept | undefined = c, seen = 0; x && seen < 6; x = x.parent ? byId.get(x.parent) : undefined, seen++) if (x.week !== undefined) return x.week;
  return undefined;
}

export interface TreeScore {
  reference: number;
  proposed: number;
  matched: number;
  recall: number;
  precision: number;
  /** Of matched concepts with a week in both, the share in the same week. */
  weekAccuracy: number;
  /** Concepts per week, and per depth (1 = top level). */
  perWeek: Record<string, number>;
  perDepth: Record<string, number>;
  missed: string[];
  extra: string[];
}

export function scoreTree(reference: Concept[], proposed: Concept[]): TreeScore {
  const m = matchConcepts(reference, proposed);
  const rBy = new Map(reference.map((c) => [c.id, c]));
  const pBy = new Map(proposed.map((c) => [c.id, c]));
  const weeks = m.map(([r, p]) => [weekOf(r, rBy), weekOf(p, pBy)]).filter(([a, b]) => a !== undefined && b !== undefined);
  const count = (key: (c: Concept) => string | undefined) => {
    const out: Record<string, number> = {};
    for (const c of proposed) {
      const k = key(c);
      if (k !== undefined) out[k] = (out[k] ?? 0) + 1;
    }
    return out;
  };
  const r3 = (x: number) => Math.round(x * 1000) / 1000;
  return {
    reference: reference.length,
    proposed: proposed.length,
    matched: m.length,
    recall: reference.length ? r3(m.length / reference.length) : 0,
    precision: proposed.length ? r3(m.length / proposed.length) : 0,
    weekAccuracy: weeks.length ? r3(weeks.filter(([a, b]) => a === b).length / weeks.length) : 0,
    perWeek: count((c) => { const w = weekOf(c, pBy); return w === undefined ? undefined : String(w); }),
    perDepth: count((c) => String(c.id.split(".").length)),
    missed: reference.filter((r) => !m.some(([x]) => x.id === r.id)).map((r) => `${r.id} ${r.label}`),
    extra: proposed.filter((p) => !m.some(([, y]) => y.id === p.id)).map((p) => `${p.id} ${p.label}`),
  };
}

/** How much repeated proposals agree: the mean, over pairs of runs, of the share of concepts they share by label. */
export function stability(runs: Concept[][]): number {
  const pairs: number[] = [];
  for (let i = 0; i < runs.length; i++) for (let j = i + 1; j < runs.length; j++) {
    const m = matchConcepts(runs[i], runs[j]).length;
    const n = Math.max(runs[i].length, runs[j].length);
    pairs.push(n ? m / n : 1);
  }
  return pairs.length ? Math.round((pairs.reduce((a, b) => a + b, 0) / pairs.length) * 1000) / 1000 : 1;
}

/** The bar a recipe has to clear before its trees are trusted (plan 0.3). */
export const TREE_BAR = { recall: 0.85, stability: 0.8 };
