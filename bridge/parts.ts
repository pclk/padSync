// Where a long lecture is cut when one call can't take all its pages, and what each part's writer is told
// about the pages the others teach (docs/developer/10-courses-and-pipeline.md, "Step 3: writing the pages").
// Erasable TypeScript only (see lib.ts).

/** A page's heading, from its text: undefined when the first line isn't one. */
export function slideTitle(text: string | undefined): string | undefined {
  const line = text?.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).find(Boolean);
  return line && line.length <= 90 && /\p{L}{3}/u.test(line) && !/[=∑∫√]/.test(line) ? line : undefined;
}

/**
 * Each numbered result a slide states, with its printed wording, so the number can be put on the right
 * explanation (bridge/pages.ts). A cross-reference in a sentence is not a new result.
 */
export function slideResults(text: string): Record<string, string> {
  const results: Record<string, string> = {};
  let at: string | undefined;
  for (const line of text.split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim())) {
    const m = /^(Theorem|Definition|Lemma|Corollary|Proposition) (\d{1,3}(?:\.\d{1,3}){1,3})\.?(?: (\([^)]*\)))?$/i.exec(line);
    if (m) {
      const name = m[1][0].toUpperCase() + m[1].slice(1).toLowerCase() + " " + m[2];
      at = Object.hasOwn(results, name) ? undefined : name;
      if (at) results[at] = m[3] ?? "";
    } else if (/^(?:proof|example|ex|solution|remark)\b/i.test(line)) at = undefined;
    else if (at && line && results[at].length < 600) results[at] = `${results[at]} ${line}`.trim();
  }
  return results;
}

const CONTINUED = /[\s(–—-]*\b(?:continued|cont(?:['’]?d)?)\b\.?\)?\s*$/i;
const plain = (title: string) => title.replace(CONTINUED, "").trim();

/** In the middle of an example or an idea that runs over several slides. */
const MIDDLE = 6;

/** What it costs to start a part at this page: nothing at a new idea, a lot in the middle of one. */
function costOf(before: string | undefined, at: string | undefined) {
  if (!at) return 0;
  if (CONTINUED.test(at) || (before && plain(before).toLowerCase() === at.toLowerCase())) return MIDDLE;
  if (/^\d+(?:\.\d+)+\.?\s+\p{L}/u.test(at)) return -2;
  return /^(?:example|solution|proof|discussion|exercise)\b/i.test(at) ? 2 : 0;
}

/** Where `count` parts end: as even as they can be with none over `max`, moved to where an idea starts. */
function endsOf(titles: (string | undefined)[], count: number, max: number): number[] {
  const n = titles.length;
  // best: the cheapest way to have the first pages in the parts so far, by how many pages that is.
  let best = new Map<number, { cost: number; ends: number[] }>([[0, { cost: 0, ends: [] }]]);
  for (let k = 1; k <= count; k++) {
    const next: typeof best = new Map();
    for (const [from, so] of best) {
      for (let to = from + 1; to <= Math.min(n, from + max); to++) {
        if (k === count ? to !== n : n - to > (count - k) * max) continue;
        const cost = so.cost + (to < n ? Math.abs(to - Math.round((k * n) / count)) + costOf(titles[to - 1], titles[to]) : 0);
        if (cost < (next.get(to)?.cost ?? Infinity)) next.set(to, { cost, ends: [...so.ends, to] });
      }
    }
    best = next;
  }
  return best.get(n)?.ends ?? [n];
}

/**
 * How many pages each part gets: about the same, no more than `max`, with a new idea opening each
 * part. When every place is needed there is no room to move a cut out of an example, so one more
 * part is used if that avoids it. Without titles the parts are simply even.
 */
export function cutParts(titles: (string | undefined)[], max: number): number[] {
  const count = Math.ceil(titles.length / max);
  const splits = (ends: number[]) => ends.slice(0, -1).filter((i) => costOf(titles[i - 1], titles[i]) >= MIDDLE).length;
  const fewest = endsOf(titles, count, max);
  const more = splits(fewest) ? endsOf(titles, count + 1, max) : fewest;
  const ends = splits(more) < splits(fewest) ? more : fewest;
  return ends.map((end, i) => end - (ends[i - 1] ?? 0));
}

/** The headings of some pages, each once. A line on most pages is the deck's own header, not a heading. */
export function headings(titles: (string | undefined)[], all = titles): string[] {
  const often = (t: string) => all.length >= 4 && all.filter((x) => x && plain(x) === t).length > all.length / 2;
  return [...new Set(titles.flatMap((t) => (t ? [plain(t)] : [])))].filter((t) => t && !often(t));
}
