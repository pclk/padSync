// Select textbook pages against the approved syllabus before running visual transcription.
import type { AgentTask, StepOutcome } from "./pipeline.ts";

export async function selectBookPages(pages: string[], tree: string, agent: AgentTask, progress: (s: string) => void, o: { name?: string; outcome?: StepOutcome } = {}) {
  const selected = new Set<number>();
  for (let start = 0; start < pages.length; start += 120) {
    const outline = pages.slice(start, start + 120).map((text, i) => ({
      page: start + i + 1,
      heading: text.slice(0, 440),
      middle: text.slice(Math.floor(text.length / 2), Math.floor(text.length / 2) + 160),
    }));
    progress(`Mapping textbook pages ${start + 1}–${start + outline.length} to the syllabus`);
    const label = `Map ${o.name ?? "the textbook"}, pages ${start + 1}–${start + outline.length}, to the syllabus`;
    const raw = await agent({
      label, phase: "outline", files: { "outline.json": JSON.stringify(outline), "concepts.json": tree },
      outFile: "ranges.json",
      prompt: () => "Read outline.json and concepts.json. Group adjacent PDF pages by section. Classify each section as teaches, prerequisite, deeper or unrelated to the approved concepts. Keep prerequisites and deeper explanations that help a learner understand an examinable topic. Keep unclear pages for closer reading. Cover each supplied page exactly once in out/ranges.json as an array of objects with first, last (inclusive PDF page numbers), relation and concepts (the IDs helped).",
    });
    let next = start + 1;
    if (!Array.isArray(raw)) throw new Error("The textbook outline is missing its page ranges.");
    for (const range of raw) {
      if (range?.first !== next || !Number.isInteger(range.last) || range.last < next || range.last > start + outline.length ||
        !["teaches", "prerequisite", "deeper", "unrelated"].includes(range.relation)) throw new Error("The textbook outline has an invalid page range.");
      if (range.relation !== "unrelated") for (let page = next; page <= range.last; page++) selected.add(page);
      next = range.last + 1;
    }
    if (next !== start + outline.length + 1) throw new Error("The textbook outline skipped pages.");
    const counts = new Map<string, number>();
    for (const range of raw) counts.set(range.relation, (counts.get(range.relation) ?? 0) + range.last - range.first + 1);
    o.outcome?.(label, `${["teaches", "prerequisite", "deeper", "unrelated"].filter((r) => counts.get(r)).map((r) => `**${r}** ${counts.get(r)} page${counts.get(r) === 1 ? "" : "s"}`).join(" · ")}. Unrelated pages are skipped; everything else is read.`);
  }
  return selected;
}
