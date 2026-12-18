// Select textbook pages against the approved syllabus before running visual transcription.
import { createHash } from "node:crypto";
import type { AgentTask, StepOutcome } from "./pipeline.ts";

interface OutlineOptions {
  name?: string;
  outcome?: StepOutcome;
  load?: (key: string) => Promise<unknown>;
  save?: (key: string, ranges: unknown) => Promise<void>;
}

const relations = ["teaches", "prerequisite", "deeper", "unrelated"];
type Range = { first: number; last: number; relation: string };

// Validate the whole batch before using any of it, including on a cache hit.
function checked(raw: unknown, first: number, last: number): Range[] | undefined {
  if (!Array.isArray(raw)) return;
  let next = first;
  for (const r of raw) {
    if (r?.first !== next || !Number.isInteger(r.last) || r.last < next || r.last > last || !relations.includes(r.relation)) return;
    next = r.last + 1;
  }
  if (next === last + 1) return raw.map(({ first, last, relation }) => ({ first, last, relation }));
}

export async function selectBookPages(pages: string[], tree: string, agent: AgentTask, progress: (s: string) => void, o: OutlineOptions = {}) {
  const selected = new Set<number>();
  for (let start = 0; start < pages.length; start += 120) {
    const outline = pages.slice(start, start + 120).map((text, i) => ({
      page: start + i + 1,
      heading: text.slice(0, 440),
      middle: text.slice(Math.floor(text.length / 2), Math.floor(text.length / 2) + 160),
    }));
    const label = `Map ${o.name ?? "the textbook"}, pages ${start + 1}–${start + outline.length}, to the syllabus`;
    const task: Parameters<AgentTask>[0] = {
      label, phase: "outline", files: { "outline.json": JSON.stringify(outline), "concepts.json": tree },
      outFile: "ranges.json",
      prompt: () => "Read outline.json and concepts.json. Group adjacent PDF pages by section. Classify each section as teaches, prerequisite, deeper or unrelated to the approved concepts. Keep prerequisites and deeper explanations that help a learner understand an examinable topic. Keep unclear pages for closer reading. Cover each supplied page exactly once in out/ranges.json as an array of objects with first, last (inclusive PDF page numbers), relation and concepts (the IDs helped).",
    };
    const key = createHash("sha256").update(JSON.stringify([task.prompt(""), task.files])).digest("hex");
    const end = start + outline.length;
    const saved = checked(await o.load?.(key), start + 1, end);
    progress(`${saved ? "Reusing the syllabus map for" : "Mapping"} textbook pages ${start + 1}–${end}`);
    const ranges = saved ?? checked(await agent(task), start + 1, end);
    if (!ranges) throw new Error("The textbook outline has missing or invalid page ranges.");
    if (!saved) await o.save?.(key, ranges);
    const counts = new Map<string, number>();
    for (const range of ranges) {
      if (range.relation !== "unrelated") for (let page = range.first; page <= range.last; page++) selected.add(page);
      counts.set(range.relation, (counts.get(range.relation) ?? 0) + range.last - range.first + 1);
    }
    if (!saved) o.outcome?.(label, `${relations.filter((r) => counts.get(r)).map((r) => `**${r}** ${counts.get(r)} page${counts.get(r) === 1 ? "" : "s"}`).join(" · ")}. Unrelated pages are skipped; everything else is read.`);
  }
  return selected;
}
