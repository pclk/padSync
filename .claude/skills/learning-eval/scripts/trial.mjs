import { CHUNK_CHARS, chunkPages, extractPages } from "../../../../bridge/pipeline.ts";
import { addressedParts } from "../../../../bridge/source-spans.ts";

// Plan from the same local extraction and grouping functions as the pipeline. No model calls.
export function chooseTrial(requested, pages, history, course, alternatives) {
  const chars = pages.reduce((sum, page) => sum + page.length, 0);
  if (!chars) throw Error("No text for a paired lesson experiment");
  const groups = (size) =>
    (chars >= 1500
      ? addressedParts(
          pages,
          pages.map((_, i) => i),
          false,
          size,
        )
      : chunkPages(pages, size)
    ).map((p) => p.text.length);
  const regular = groups(CHUNK_CHARS),
    small = groups(CHUNK_CHARS / 2);
  const plan = { requested, trial: requested, chars, regular, small };
  if (requested !== "context" || regular.join() !== small.join()) return plan;

  // Prefer a writer intervention not recently evaluated on this same sample.
  const previous = history.filter((r) => r.evidence.course === course).map((r) => r.evidence.trial);
  const trial = alternatives.toSorted((a, b) => previous.indexOf(a) - previous.indexOf(b))[0];
  if (!trial) throw Error("No applicable lesson experiment");
  return { ...plan, trial, reason: "Both context sizes produce identical reading batches" };
}

export async function planTrial(sample, requested, history, trials) {
  const { pages } = await extractPages(sample.file);
  return chooseTrial(
    requested,
    pages,
    history,
    sample.course,
    trials.filter((t) => t[1] === "--writerHint").map(([name]) => name),
  );
}
