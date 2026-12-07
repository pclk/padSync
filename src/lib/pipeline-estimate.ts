import type { CourseConcept, SourceEntity } from "./types";

// What a Process run will cost before it starts (docs/developer/10-courses-and-pipeline.md, "Before a run"): AI calls and
// time, as a range from the files' sizes. padSync doesn't see the files' pages, so the range spans
// "no page needs reading as maths" to "every page does" (bridge/math-pages.ts), and a book's
// outline call (bridge/book-outline.ts) stands in for its pages. Rough on purpose: it says what
// kind of run this is (a few minutes or an hour), not what it will cost to the call.

/** Bytes per PDF page: the median of 40 course PDFs (CS1231S, MA1521) was 33 KB; slides with pictures run far bigger. */
const PDF_PAGE_BYTES = 35_000;
/** Characters of text per page, and per part the model reads at once (bridge/pipeline.ts CHUNK_CHARS). */
const PAGE_CHARS = 2_000;
const PART_CHARS = 60_000;
/** Maths pages go 4 to a call, and many are read twice to compare (bridge/math-pages.ts). */
const MATHS_BATCH = 4;
const MATHS_READS = 1.6;
/** A lecture recording: bytes per hour of video, and calls per hour (one part of transcript each). */
const VIDEO_BYTES_PER_HOUR = 300_000_000;
/** Seconds per call, and how many run at once (maths batches, 3 at a time). */
const SECONDS_PER_CALL = 45;
/** A week's writing calls side by side (bridge/compose.ts WRITERS). */
const WRITERS = 2;
const BOOK_RE = /(?:^|\/)(?:text ?books?|books?|readings?|references?)\//i;

export interface RunEstimate {
  calls: [number, number];
  minutes: [number, number];
  /** Weeks whose pages are written again afterwards. */
  weeks: number;
}

const pagesOf = (size: number) => Math.max(1, Math.round(size / PDF_PAGE_BYTES));

/** The AI calls and minutes processing these sources will take, low to high, with the weeks they touch written again. */
export function estimateRun(sources: SourceEntity[], concepts: CourseConcept[]): RunEstimate {
  let low = 0;
  let high = 0;
  let mathsHigh = 0;
  for (const s of sources) {
    const d = s.data;
    if (d.class === "video") {
      const calls = Math.max(1, Math.ceil(d.size / VIDEO_BYTES_PER_HOUR));
      low += calls;
      high += calls;
      continue;
    }
    const pdf = /\.pdf$/i.test(d.path);
    const pages = pdf ? pagesOf(d.size) : Math.max(1, Math.round(d.size / PAGE_CHARS));
    const book = pages >= 80 && BOOK_RE.test(d.path);
    // A book: an outline call, then about a quarter of it read (what teaches or helps the course's concepts).
    const read = book ? Math.ceil(pages / 4) : pages;
    const parts = Math.max(1, Math.ceil((read * PAGE_CHARS) / PART_CHARS));
    low += parts + (book ? 1 : 0);
    high += parts + (book ? 1 : 0);
    if (pdf && d.class !== "admin") {
      const maths = Math.ceil((read / MATHS_BATCH) * MATHS_READS);
      high += maths;
      mathsHigh += maths;
    }
  }
  // The weeks these sources are likely about: all of them, when nothing says otherwise (a re-render is cheap, from the cache).
  const weeks = new Set(concepts.map((c) => c.week).filter((w): w is number => w !== undefined));
  const perWeek = sources.length ? Math.min(weeks.size, Math.max(1, Math.ceil(sources.length / 3))) : 0;
  const conceptsPerWeek = weeks.size ? concepts.length / weeks.size : 0;
  // Each concept written and checked, plus the week's own writing.
  const writing = Math.round(perWeek * (conceptsPerWeek * 2 + 2));
  low += writing;
  high += writing;
  // Maths batches run 3 at a time, a week's writing 2 at a time (bridge/compose.ts WRITERS).
  const minutes = (calls: number, maths: number) => Math.max(1, Math.round(((calls - maths - writing) * SECONDS_PER_CALL + (maths * SECONDS_PER_CALL) / 3 + (writing * SECONDS_PER_CALL) / WRITERS) / 60));
  return { calls: [low, high], minutes: [minutes(low, 0), minutes(high, mathsHigh)], weeks: perWeek };
}

/** "About 12 AI calls, ~9 min" or "About 12–40 AI calls, 9–25 min". */
export function describeEstimate(e: RunEstimate): string {
  const range = ([a, b]: [number, number]) => (a === b ? `${a}` : `${a}–${b}`);
  return `About ${range(e.calls)} AI calls, ${e.minutes[0] === e.minutes[1] ? `~${e.minutes[0]}` : range(e.minutes)} min`;
}
