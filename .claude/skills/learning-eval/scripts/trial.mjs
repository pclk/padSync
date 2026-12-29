import { CHUNK_CHARS, chunkPages, extractPages } from "../../../../bridge/pipeline.ts";
import { readAsPicture } from "../../../../bridge/math-pages.ts";
import { addressedParts } from "../../../../bridge/source-spans.ts";

// Plan from the same local extraction and grouping functions as the pipeline. No model calls.
/** `pages` have the text left for the passage reader: "" where the writer gets the page as a picture. `writers`
 * are the trials that change only the writer's prompt, which any sample can take. */
export function chooseTrial(requested, pages, history, course, writers) {
  if (!pages.length) throw Error("No pages for a paired lesson experiment");
  const chars = pages.reduce((sum, page) => sum + page.length, 0);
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
  const regular = chars ? groups(CHUNK_CHARS) : [],
    small = chars ? groups(CHUNK_CHARS / 2) : [];
  const plan = { requested, trial: requested, pages: pages.length, pictures: pages.filter((p) => !p).length, chars, regular, small };
  if (writers.includes(requested)) return plan;
  const reason = !chars
    ? "The writer gets every page as a picture, so no passages are picked"
    : requested === "context" && regular.join() === small.join()
      ? "Both context sizes produce identical reading batches"
      : "";
  if (!reason) return plan;

  // The writer trial not evaluated on this sample for the longest. History starts with the latest night.
  const previous = history.filter((r) => r.evidence.course === course).map((r) => r.evidence.trial);
  const since = (name) => (previous.includes(name) ? previous.indexOf(name) : previous.length);
  const trial = writers.toSorted((a, b) => since(b) - since(a))[0];
  if (!trial) throw Error("No applicable lesson experiment");
  return { ...plan, trial, reason };
}

export async function planTrial(sample, requested, history, writers) {
  const { pages, ocr, figures } = await extractPages(sample.file);
  const left = pages.map((page, i) => (readAsPicture(page, ocr?.includes(i + 1), !!figures?.[i]) ? "" : page));
  return chooseTrial(requested, left, history, sample.course, writers);
}
