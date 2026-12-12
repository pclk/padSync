import { PRESETS, type Processing } from "./course-processing";
import type { CourseConcept, SourceEntity } from "./types";

// What a Process run will cost before it starts (docs/developer/10-courses-and-pipeline.md, "Choosing a processing preset"): AI calls and
// time, as a range from the files' sizes. padSync doesn't see the files' pages, so the range spans
// "no page needs reading as maths" to "every page does" (bridge/math-pages.ts), with outlines
// for long books (bridge/book-outline.ts). Rough on purpose: it says what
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
  /** Approximate tokens in the source text alone, before prompts, images and writing. */
  sourceTokens: number;
  writingCalls: number;
  /** Weeks likely to be touched. */
  weeks: number;
}

const pagesOf = (size: number) => Math.max(1, Math.round(size / PDF_PAGE_BYTES));

/** The AI calls and minutes processing these sources will take, low to high, with the weeks they touch written again. */
export function estimateRun(sources: SourceEntity[], concepts: CourseConcept[], settings: Processing = PRESETS.moderate): RunEstimate {
  let reading = 0;
  let mathsHigh = 0;
  let characters = 0;
  const partSize = settings.smallParts ? PART_CHARS / 2 : PART_CHARS;
  for (const { data: d } of sources) {
    const pdf = /\.pdf$/i.test(d.path);
    const video = d.class === "video";
    const pages = pdf ? pagesOf(d.size) : Math.max(1, Math.round(d.size / PAGE_CHARS));
    const outline = !video && !settings.fullBooks && pages >= 80 && BOOK_RE.test(d.path);
    // An outline per 120 pages, then roughly a quarter of the book read in detail.
    const read = outline ? Math.ceil(pages / 4) : pages;
    const chars = video ? PART_CHARS * d.size / VIDEO_BYTES_PER_HOUR : pdf || outline ? read * PAGE_CHARS : d.size;
    characters += chars;
    reading += Math.max(1, Math.ceil(chars / partSize)) + (outline ? Math.ceil(pages / 120) : 0);
    if (pdf && d.class !== "admin" && !video) mathsHigh += Math.ceil(Math.ceil(read / MATHS_BATCH) * MATHS_READS);
  }
  const weeks = new Set(concepts.map((c) => c.week).filter((w): w is number => w !== undefined));
  const weekCount = weeks.size || (concepts.length ? 1 : 0);
  const touched = sources.length ? Math.min(weekCount, Math.ceil(sources.length / 3)) : 0;
  // compose.ts packs up to four concepts per call, then summarises and checks each week.
  // Use two per batch as a midpoint, since evidence size is unknown before reading.
  const batches = weekCount ? Math.ceil(concepts.length / weekCount / 2) : 0;
  const writingWeeks = settings.commentary ? touched : 0;
  const writingCalls = writingWeeks * (batches + 2);
  const calls = reading + writingCalls;
  const minutes = (maths: number) => calls ? Math.max(1, Math.round(
    (reading + maths / 3 + writingWeeks * (Math.ceil(batches / WRITERS) + 2)) * SECONDS_PER_CALL / 60,
  )) : 0;
  return { calls: [calls, calls + mathsHigh], minutes: [minutes(0), minutes(mathsHigh)], weeks: touched,
    sourceTokens: Math.ceil(characters / 4), writingCalls };
}

/** "About 12 AI calls, ~9 min" or "About 12–40 AI calls, 9–25 min". */
export function describeEstimate(e: RunEstimate): string {
  const range = ([a, b]: [number, number]) => (a === b ? `${a}` : `${a}–${b}`);
  return `About ${range(e.calls)} AI calls, ${e.minutes[0] === e.minutes[1] ? `~${e.minutes[0]}` : range(e.minutes)} min`;
}
