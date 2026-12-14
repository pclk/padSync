import type { RunStep } from "./run-steps";
import type { PipelineProgress } from "./pipeline-progress";

type Excerpt = { title: string; text: string; page?: number };
export interface ReadingPreview {
  file: string;
  sourceId?: string;
  title: string;
  pages: number[];
  page?: number;
  excerpts: Excerpt[];
  outcome?: string;
  streaming: boolean;
  key: string;
}

const imageNumber = (name: string) => Number(/^page-(\d+)\.jpg$/i.exec(name)?.[1]) || undefined;
function pageNumbers(text?: string) {
  const sequence = text?.match(/\bpages? (\d+(?:, *\d+)*)/i)?.[1];
  return sequence ? sequence.split(",").map(Number).filter(n => n > 0 && Number.isSafeInteger(n)) : [];
}

function decode(fragment: string) {
  try { return JSON.parse('"' + fragment + '"') as string; }
  catch { return ""; }
}

// A step card contains a bounded stream tail or a fenced, possibly truncated
// JSON result. Only lift actual text fields. Never interpret model HTML here.
function excerptsFor(step: RunStep, pages: number[]): Excerpt[] {
  const raw = step.output || step.progress || "";
  if (step.phase === "maths") {
    const out: Excerpt[] = [];
    for (const m of raw.matchAll(/"page-(\d+)\.jpg"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/g)) {
      const page = Number(m[1]);
      const text = decode(m[2]);
      if (text && (!pages.length || pages.includes(page))) out.push({ page, title: "Page " + page, text });
    }
    return out;
  }
  if (step.phase !== "breakdown" && step.phase !== "outline") return [];
  const out: Excerpt[] = [];
  // Addressed quotes are source block IDs. Don't present them as page numbers
  // or invented passages when only the titles are available.
  const matches = [...raw.matchAll(/"title"\s*:\s*"((?:[^"\\]|\\.)*)"/g)];
  for (const [i, m] of matches.entries()) {
    const fields = raw.slice(m.index, matches[i + 1]?.index);
    const text = decode(fields.match(/"quote"\s*:\s*"((?:[^"\\]|\\.)*)"/)?.[1] ?? "");
    const title = decode(m[1]);
    if (title) out.push({ title, text });
  }
  return out;
}

/** Follow the current call even when its batch is not the last progress
 * line. Parallel batches have different input images, and a comparison pass
 * may have fewer pages than the initial pass. */
export function readingPreview(activity: PipelineProgress | undefined, steps: RunStep[]): ReadingPreview | undefined {
  if (activity?.stage !== "sources" || !activity.file) return;
  const file = activity.file;
  const related = steps.filter(s => {
    if (s.source) return activity.sourceId ? s.source.id === activity.sourceId : s.source.name === file;
    if (s.phase === "maths") {
      const prefix = s.title.split(": ")[0] + ": " + file + ", page";
      return s.title.startsWith(prefix.slice(0, 80));
    }
    if (s.phase === "breakdown") {
      const prefix = "Pick passages from " + file;
      return s.title === prefix.slice(0, 80) || s.title.startsWith(prefix + " (part ");
    }
    return s.phase === "outline" && s.title.startsWith(("Map " + file + ", pages ").slice(0, 80));
  });
  const active = activity.active ? related.findLast(s => s.status === "running" && s.title === activity.task)
    ?? related.findLast(s => s.status === "running") : undefined;
  const task = active?.title || activity.task;
  const images = active?.inputs?.flatMap(input => imageNumber(input.name) ?? []) ?? [];
  const pages = images.length ? images : pageNumbers(task);
  if (!pages.length && !active) pages.push(...pageNumbers(activity.caption));
  const results = active ? excerptsFor(active, pages) : [];
  let from = active;
  if (!results.length) {
    for (const s of [...related].reverse()) {
      if (s.status !== "done") continue;
      const previous = excerptsFor(s, pages);
      if (previous.length) {
        results.push(...previous);
        from = s;
        break;
      }
    }
  }
  const page = (from === active && active ? results.at(-1)?.page : results[0]?.page) || pages[0];
  // Keep the first visible excerpt aligned with the original as the next page streams in.
  if (page && results.at(-1)?.page === page && results.length > 1) results.unshift(results.pop()!);
  if (!pages.length) pages.push(...results.flatMap(r => r.page ?? []));
  const part = task?.match(/\((part \d+ of \d+)\)$/)?.[1];
  const title = part ? "Picking passages · " + part : task?.startsWith("Read the disputed") ? "Resolving discrepancies" :
    task?.includes("again, to compare") ? "Checking transcription" : activity.caption || "Reading source";
  return { file, sourceId: activity.sourceId, title, pages, page, excerpts: results, outcome: from?.outcome,
    streaming: !!active && active === from && results.length > 0,
    key: [file, active?.id, from?.id, page].join("/") };
}

/** Resolve a generated citation to the same location as a manual citation click. */
export function firstCitation(html?: string) {
  if (!html || !html.includes("data-source")) return;
  const template = document.createElement("template");
  template.innerHTML = html;
  const mark = template.content.querySelector<HTMLElement>("[data-source]");
  if (!mark?.dataset.source) return;
  const page = Number(mark.dataset.sourcePage), time = Number(mark.dataset.t);
  return { id: mark.dataset.source,
    page: Number.isSafeInteger(page) && page > 0 ? page : undefined,
    seconds: Number.isFinite(time) && time >= 0 ? time : undefined };
}
