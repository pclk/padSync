import type { PageUnit } from "./pages.ts";

// Practice for a concept from across the course (FT-036): the tutorial and past-paper problems that
// exercise it, from any week, not just the concept's own. Ranked by how directly they are about it
// — a problem that also needs this concept, then problems on concepts linked to it, then problems on
// the earlier concepts it builds on (a refresher) — tutorial problems before past-paper ones, and
// never a problem the concept's own section already shows.

export interface PracticeItem {
  unit: PageUnit;
  /** Why it's here: it needs this concept, it's on a linked concept, or on one this builds on. */
  via: "concept" | "related" | "earlier";
  /** The week of the concept it's mainly about, when known. */
  week?: number;
}

export interface PracticeInput {
  /** Units by concept, the whole course (mainly about it, then those that also need it). */
  units: (conceptId: string) => PageUnit[];
  /** Concepts linked to this one (CourseConcept.related, either way round). */
  related: string[];
  /** Earlier concepts this one builds on. */
  earlier: string[];
  /** The week a concept is taught in. */
  weekOf: (conceptId: string) => number | undefined;
  /** At most this many tutorial problems, and as many past-paper ones (default 2). */
  perKind?: number;
}

const isProblem = (u: PageUnit) => u.kind === "problem" || u.kind === "exercise";
/** Shorter first among equals: quicker to try in a sequence. */
const shorter = (a: PageUnit, b: PageUnit) => a.quote.length - b.quote.length;

export function conceptPractice(conceptId: string, o: PracticeInput): PracticeItem[] {
  // What the concept's own section shows (its own problems): not repeated.
  const own = new Set(o.units(conceptId).filter((u) => u.concepts[0] === conceptId).map((u) => u.id));
  const seen = new Set(own);
  const ranked: PracticeItem[] = [];
  const take = (units: PageUnit[], via: PracticeItem["via"]) => {
    for (const u of units.filter(isProblem).sort(shorter)) {
      if (seen.has(u.id)) continue;
      seen.add(u.id);
      ranked.push({ unit: u, via, ...(o.weekOf(u.concepts[0]) !== undefined ? { week: o.weekOf(u.concepts[0]) } : {}) });
    }
  };
  // ① Problems mainly about another concept that also need this one.
  take(o.units(conceptId).filter((u) => u.concepts[0] !== conceptId && u.concepts.includes(conceptId)), "concept");
  // ② Problems on concepts linked to it.
  for (const r of o.related) take(o.units(r).filter((u) => u.concepts[0] === r), "related");
  // ③ Problems on what it builds on, from earlier weeks.
  for (const e of o.earlier) take(o.units(e).filter((u) => u.concepts[0] === e), "earlier");
  const n = o.perKind ?? 2;
  const tutorial = ranked.filter((p) => !p.unit.pastYear).slice(0, n);
  const pastPaper = ranked.filter((p) => p.unit.pastYear).slice(0, n);
  return [...tutorial, ...pastPaper];
}
