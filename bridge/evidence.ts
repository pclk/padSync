// Changed evidence (FT-030): when a source is processed again after it changed, which of its
// passages say something different now. Old and new units are paired by concept, kind and how
// much of their wording they share; a pair whose words differ beyond spacing and punctuation is a
// changed passage, carried in the pipeline's result to the notes that rest on it
// (src/lib/evidence-diff.ts). Pure, for tests/evidence-diff.test.ts.

export interface ChangedPassage {
  sourceId: string;
  concept?: string;
  oldQuote: string;
  newQuote: string;
  oldCite: string;
  newCite: string;
}

interface UnitLike { id: string; kind: string; concepts: string[]; quote: string; page?: number; title?: string }

/** Lower-case words, spacing and punctuation gone: what "the same wording" means here. */
export const words = (s: string) => s.toLowerCase().normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [];

/** Shared words over all distinct words of both: 1 the same, 0 nothing in common. */
export function overlap(a: string, b: string) {
  const x = new Set(words(a)), y = new Set(words(b));
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

/** At most this many per source, so one reworded deck can't flood a result. */
export const MAX_CHANGED_PER_SOURCE = 40;

export function changedPassages(source: { id: string; name: string }, before: UnitLike[], after: UnitLike[]): ChangedPassage[] {
  const cite = (u: UnitLike) => `${source.name}${u.page ? `, p. ${u.page}` : ""}${u.title ? ` (${u.title})` : ""}`;
  const out: ChangedPassage[] = [];
  const used = new Set<string>();
  for (const old of before) {
    // The same wording is unchanged, whatever its id or page now.
    const same = words(old.quote).join(" ");
    // PDF extraction may restore lost spaces inside code signatures. In prose, word
    // boundaries still matter ("not able" and "notable" mean different things).
    const signature = /(?:\[\]|\w+\s*\([^)]*\)\s*[{;])/.test(old.quote) && old.quote.replace(/\s+/g, "");
    if (after.some((n) => words(n.quote).join(" ") === same || (signature && n.quote.replace(/\s+/g, "") === signature))) continue;
    // Its successor: the same concept and kind, sharing the most words (and enough of them).
    let best: UnitLike | null = null, score = 0;
    for (const n of after) {
      if (used.has(n.id) || n.kind !== old.kind || n.concepts[0] !== old.concepts[0]) continue;
      const o = overlap(old.quote, n.quote);
      if (o > score) { best = n; score = o; }
    }
    if (!best || score < 0.3) continue;
    used.add(best.id);
    out.push({ sourceId: source.id, concept: old.concepts[0], oldQuote: old.quote.slice(0, 2000), newQuote: best.quote.slice(0, 2000), oldCite: cite(old), newCite: cite(best) });
    if (out.length >= MAX_CHANGED_PER_SOURCE) break;
  }
  return out;
}
