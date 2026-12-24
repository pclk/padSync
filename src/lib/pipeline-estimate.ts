import { pageNumbers } from "../../bridge/page-ranges";
import { bookPdf, BOOK_FOLDER, PRESETS, type Processing } from "./course-processing";
import { readingTree } from "../../bridge/reading-input";
import { contentHash } from "./context";
import { isTextbook } from "./supplementary";
import type { RunRecord } from "./course-jobs";
import type { RunPhase } from "./run-steps";
import type { CourseConcept, CourseData, SourceEntity } from "./types";

// Match the two concepts branches in bridge/pipeline.ts. The course samples files
// up to a text budget, so this is an eligible count, not a promise to read them all.
export function topicInputs(course: CourseData, sources: SourceEntity[], models: Processing["models"],
  reorganise?: { week: number; sources: string[] }) {
  const ids = reorganise && new Set(reorganise.sources);
  const files = sources.filter(({ id, data: d, deleted }) => !deleted && d.state !== "deleted" &&
    (!d.supplementary || isTextbook(d)) && (ids ? ids.has(id) && d.class !== "admin" :
      ["admin", "readable", "problem"].includes(d.class)));
  const key = contentHash(JSON.stringify([reorganise?.week, models, course.concepts, course.weeks, course.assessment,
    files.map(({ id, data: d }) => [id, d.path, d.fingerprint, d.class])]));
  return { eligible: files.length, key };
}

export function proposalUsage(usage: RunRecord["tokenUsage"]) {
  if (!usage || usage.calls <= 0 || usage.reported !== usage.calls || usage.cacheAmbiguous ||
      usage.input + usage.output <= 0) return;
  return { input: usage.input, output: usage.output };
}

export function topicEstimate(inputs: ReturnType<typeof topicInputs>, runs: RunRecord[]) {
  const match = runs.find(r => r.kind === "concepts" && r.topicKey === inputs.key &&
    !r.tokenUsage?.fallbackModels?.length && proposalUsage(r.tokenUsage));
  return { eligible: inputs.eligible, previous: proposalUsage(match?.tokenUsage) };
}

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
/** Maths pages go 6 to a call, and many are read twice to compare (bridge/math-pages.ts). */
const MATHS_BATCH = 6;
const MATHS_READS = 1.6;
/** A lecture recording: bytes per hour of video, and calls per hour (one part of transcript each). */
const VIDEO_BYTES_PER_HOUR = 300_000_000;
/** Seconds per call, and how many run at once (maths batches, 3 at a time). */
const SECONDS_PER_CALL = 45;
/** A week's writing calls side by side (bridge/compose.ts WRITERS). */
const WRITERS = 2;

export interface RunEstimate {
  excludedBooks: number;
  calls: [number, number];
  minutes: [number, number];
  /** Approximate tokens in the source text alone, before prompts, images and writing. */
  sourceTokens: number;
  writingCalls: number;
  /** Task content, excluding CLI context, hidden thinking and optional maths transcription. */
  inputTokens: [number, number];
  outputTokens: [number, number];
  reasoningTokens?: number;
  mathsTokens: { input: number; output: number };
  /** Weeks likely to be touched. */
  weeks: number;
}

const pagesOf = (size: number) => Math.max(1, Math.round(size / PDF_PAGE_BYTES));

/** The AI calls and minutes processing these sources will take, low to high, with the weeks they touch written again. */
export function estimateRun(sources: (SourceEntity & {readingPages?:string})[], concepts: CourseConcept[], settings: Processing = PRESETS.moderate, runs: RunRecord[] = [], direct = false): RunEstimate {
  const included = settings.excludeBookPdfs ? sources.filter(s => s.readingPages || !bookPdf(s.data.path)) : sources;
  let reading = 0;
  let mathsHigh = 0;
  // Default bridge has two source readers. A single long file still
  // selects its passages in order even if the second reader is free.
  let longestRead = 0;
  let characters = 0;
  let outlinePages = 0;
  let outlineCalls = 0;
  let mathsPages = 0;
  let originals = 0;
  const partSize = settings.smallParts ? PART_CHARS / 2 : PART_CHARS;
  for (const { data: d, readingPages } of included) {
    const pdf = /\.pdf$/i.test(d.path);
    const video = d.class === "video";
    const still = /\.(?:jpe?g|png|gif|webp)$/i.test(d.path);
    const pages = readingPages ? pageNumbers(readingPages).size : still ? 1 : pdf ? pagesOf(d.size) : Math.max(1, Math.round(d.size / PAGE_CHARS));
    const outline = !readingPages && !video && !settings.fullBooks && pages >= 80 && BOOK_FOLDER.test(d.path);
    // An outline per 120 pages, then roughly a quarter of the book read in detail.
    const read = outline ? Math.ceil(pages / 4) : pages;
    const chars = video ? PART_CHARS * d.size / VIDEO_BYTES_PER_HOUR : pdf || still || outline ? read * PAGE_CHARS : d.size;
    characters += chars;
    const parts = Math.max(1, Math.ceil(chars / partSize));
    longestRead = Math.max(longestRead, parts + (outline ? Math.ceil(pages / 120) : 0));
    reading += parts;
    if (outline) {
      outlinePages += pages;
      outlineCalls += Math.ceil(pages / 120);
    }
    if (direct && (pdf || still) && d.class!=="admin") originals += read;
    if (!direct && (pdf || still) && d.class !== "admin" && !video && settings.model?.agent !== "antigravity") {
      // We cannot know which PDFs will be held until the Mac reads them.
      // Bound only the transcription scenario. Keep the text forecast intact.
      const images = pdf ? Math.min(read, settings.maxMathsPages ?? read) : read;
      mathsHigh += Math.ceil(Math.ceil(images / MATHS_BATCH) * MATHS_READS);
      mathsPages += images;
    }
  }
  const weeks = new Set(concepts.map((c) => c.week).filter((w): w is number => w !== undefined));
  const weekCount = weeks.size || (concepts.length ? 1 : 0);
  const touched = included.length ? Math.min(weekCount, Math.ceil(included.length / 3)) : 0;
  // compose.ts packs up to four concepts per call, then summarises and checks each week.
  // Use two per batch as a midpoint, since evidence size is unknown before reading.
  const batches = weekCount ? Math.ceil(concepts.length / weekCount / (direct ? 7 : 2)) : 0;
  const writingWeeks = settings.commentary ? touched : 0;
  const summaries = direct && batches===1 ? 0 : writingWeeks;
  const checks = direct ? 0 : writingWeeks;
  const writingCalls = writingWeeks * batches + summaries + checks;
  const calls = reading + outlineCalls + writingCalls;
  // Workload scenarios, not billing limits. Reading repeats the topic tree and
  // instructions per part. Book outlines sample up to 600 characters per page.
  const sourceTokens = Math.ceil(characters / 4);
  const treeTokens = Math.ceil(readingTree(concepts).length / 4);
  const textIn = sourceTokens + reading * (treeTokens + 800) + outlinePages * 150 + outlineCalls * (treeTokens + 200);
  const topics = weekCount ? Math.ceil(writingWeeks * concepts.length / weekCount) : 0;
  // Sparse vs dense extraction. Include the selected passages as evidence in
  // writing and the resulting claims again in verification (bridge/compose.ts).
  function workload(dense: boolean) {
    const passages = Math.ceil(sourceTokens * (dense ? 0.35 : 0.1)) + reading * 100;
    const prose = topics * (dense ? 1200 : 400);
    // Study writing can start from local indexing alone. The high
    // scenario includes selection, original images and a targeted review.
    if (direct) {
      const images = Math.min(originals, writingWeeks*batches*12);
      const input = writingCalls*1200 + (writingWeeks ? passages : 0);
      return {
        input: input + (dense ? textIn + images*1600 + writingWeeks*800 : 0),
        output: prose + (dense ? passages + outlinePages*10 + writingWeeks*300 : 0),
      };
    }
    const writingIn = writingWeeks ? 2 * passages + prose + writingWeeks * (batches * 1200 + 600) : 0;
    return { input: textIn + writingIn, output: passages + outlinePages * 10 + prose + writingWeeks * (dense ? 900 : 300) };
  }
  const low = workload(false);
  const high = workload(true);
  const reasoningTokens = estimateReasoning(settings, runs, {
    breakdown: direct ? 0 : reading, outline: direct ? 0 : outlineCalls, write: batches * writingWeeks, summary: summaries, check: checks,
  });
  // Use stage-specific rates on this course and login. Avoid extrapolating
  // from one unusually fast response or time spent queued for a plan reset.
  const seconds = (phase:RunPhase) => {
    let ms=0, samples=0;
    const selected=settings.model;
    if(selected?.options.model)for(const {model,tokenUsage:u} of runs){
      if(model?.agent!==selected.agent || model.options.model!==selected.options.model ||
        model.options.effort!==selected.options.effort || model.options.account!==selected.options.account ||
        !u || u.fallbackModels?.length || u.calls!==u.reported || !u.phaseMs?.[phase])continue;
      ms+=u.phaseMs[phase];
      samples+=u.phases[phase]?.calls??0;
    }
    return samples>=3 ? ms/(samples*1000) : SECONDS_PER_CALL;
  };
  const minutes = (maths: number) => calls ? Math.max(1, Math.round(
    ((direct && !maths ? 0 : Math.max(longestRead, Math.ceil((reading + outlineCalls) / 2))*seconds("breakdown")) + (direct ? maths*seconds("check") : maths / 3 * seconds("maths")) +
      writingWeeks * Math.ceil(batches / WRITERS)*seconds("write") + summaries*seconds("summary") + checks*seconds("check")) / 60,
  )) : 0;
  return { excludedBooks: sources.length - included.length, calls: [direct ? writingCalls : calls, calls + (direct ? writingWeeks : mathsHigh)], minutes: [direct && !writingCalls ? 0 : minutes(0), minutes(direct ? writingWeeks : mathsHigh)], weeks: touched,
    sourceTokens, writingCalls, inputTokens: [low.input, high.input], outputTokens: [low.output, high.output], reasoningTokens,
    // Same 1,600 tokens per image as chat-cost.ts. Keep this scenario separate
    // so a regular PDF is not automatically priced as a scan.
    mathsTokens: { input: Math.ceil(mathsPages * MATHS_READS * 1600), output: Math.ceil(mathsPages * MATHS_READS * PAGE_CHARS / 4) },
  };
}

/** Hidden reasoning has no fixed ratio to the answer. Estimate only from this
 * course's reported counts for the same explicit model, effort and kinds of work. */
function estimateReasoning(settings: Processing, runs: RunRecord[], work: Partial<Record<RunPhase, number>>) {
  const choice = settings.model;
  if (!choice?.options.model) return;
  const history = runs.filter(({ model, tokenUsage }) => model?.agent === choice.agent
    && model.options.model === choice.options.model && model.options.effort === choice.options.effort
    && tokenUsage && !tokenUsage.fallbackModels?.length && tokenUsage.reported === tokenUsage.calls);
  let total = 0;
  let samples = 0;
  for (const [phase, needed] of Object.entries(work)) {
    if (!needed) continue;
    let tokens = 0;
    let calls = 0;
    for (const run of history) {
      const group = run.tokenUsage?.phases?.[phase as RunPhase];
      if (group?.reasoning === undefined) continue;
      tokens += group.reasoning;
      calls += group.calls;
    }
    if (!calls) return;
    samples += calls;
    total += needed * tokens / calls;
  }
  return samples >= 3 ? Math.round(total) : undefined;
}

/** Tokens one week took: writing its lesson with the checks, and choosing the textbook's parts. */
export interface LessonUsage { lesson: number; textbook: number }

/** What a run that wrote `weeks` lessons used for each; nothing when it wrote none (their pages came from the cache). */
export function lessonUsage(usage: RunRecord["tokenUsage"], weeks: number): LessonUsage | undefined {
  const of = (...phases: RunPhase[]) => phases.reduce((n, p) => n + (usage?.phases?.[p]?.input ?? 0) + (usage?.phases?.[p]?.output ?? 0), 0);
  // A mixed run doesn't say which week paid for which calls. Book scans can dwarf all the prose.
  if (weeks !== 1 || !usage || usage.reported !== usage.calls || usage.cacheAmbiguous || !of("write")) return undefined;
  const book = usage.bookChecks;
  const lesson = of("write", "summary", "check") - (book ? book.input + book.output : 0);
  if (lesson <= 0) return undefined;
  return { lesson, textbook: of("outline") };
}

/** What writing a week again from nothing should use, going by what it, another week or the last run took on this device. */
export function rewriteForecast(week: number, known: Record<number, LessonUsage>, runs: RunRecord[]): { lesson: string; textbook: string } {
  const about = (n: number) => `about ${Math.max(1, Math.round(n / 1000)).toLocaleString("en-US")}k tokens`;
  const others = Object.entries(known);
  const last = runs.filter((r) => r.change !== "revise").flatMap((r) => lessonUsage(r.tokenUsage, 1) ?? [])[0];
  const [from, used] = known[week] ? [`Week ${week} used`, known[week]] as const
    : others.length ? [`Week ${others.at(-1)![0]} used`, others.at(-1)![1]] as const
    : last ? ["the last run that wrote a lesson used", last] as const : [];
  if (!used) return { lesson: "Its usage isn't known yet: no run on this device has written a lesson for this course.", textbook: "" };
  return {
    lesson: `Expect ${about(used.lesson)}, which is what ${from} last time.`,
    textbook: used.textbook ? `Choosing the textbook parts again adds ${about(used.textbook)}.` : "",
  };
}

/** "About 12 AI calls, ~9 min" or "About 12–40 AI calls, 9–25 min". */
export function describeEstimate(e: RunEstimate): string {
  const range = ([a, b]: [number, number]) => (a === b ? `${a}` : `${a}–${b}`);
  return `About ${range(e.calls)} AI calls, ${e.minutes[0] === e.minutes[1] ? `~${e.minutes[0]}` : range(e.minutes)} min`;
}
