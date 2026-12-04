import { warmStrokePaths } from "./render";
import type { StrokeEntity } from "@/lib/types";

// A tile coming into view with thousands of strokes whose outlines were never computed would
// compute them all in one frame (perfect-freehand per stroke): 26 ms on a dense page. Instead
// their outlines are computed a few milliseconds per frame, tiles on screen first, and the tile
// paints in one go once all are ready. Only the outlines are spread out: painting part of a tile
// would put pen under highlighter, or darken overlapping highlighters twice.

/** Milliseconds of outline work per frame. */
export const WARM_BUDGET_MS = 5;

interface Job {
  strokes: StrokeEntity[];
  next: number;
  onScreen: () => boolean;
  ready: () => void;
}

const jobs = new Set<Job>();
let scheduled = false;

/** Warms `strokes`' outlines in the background, then calls `ready`. Returns the cancel. */
export function warmThenPaint(strokes: StrokeEntity[], ready: () => void, onScreen: () => boolean = () => true): () => void {
  const job: Job = { strokes, next: 0, onScreen, ready };
  jobs.add(job);
  schedule();
  return () => void jobs.delete(job);
}

/** Jobs waiting (the debug probe). */
export const warmJobs = () => jobs.size;

function schedule() {
  if (scheduled || !jobs.size) return;
  scheduled = true;
  requestAnimationFrame(() => setTimeout(run));
}

/** One frame's work: on-screen tiles first. Exported for tests. */
export function run(budget = WARM_BUDGET_MS) {
  scheduled = false;
  const deadline = performance.now() + budget;
  const order = [...jobs].sort((a, b) => Number(b.onScreen()) - Number(a.onScreen()));
  for (const job of order) {
    if (!jobs.has(job)) continue;
    job.next = warmStrokePaths(job.strokes, job.next, deadline);
    if (job.next >= job.strokes.length) {
      jobs.delete(job);
      job.ready();
    }
    if (performance.now() >= deadline) break;
  }
  schedule();
}
