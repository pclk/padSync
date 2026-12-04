import type { BundleFile } from "./context";
import { db } from "./db";
import { htmlText } from "./html-page";
import { courseNotebooks } from "./sources";
import { courseStudy } from "./study";
import type { FolderEntity, SectionEntity } from "./types";

// Course evidence found for a question (FT-040), without the student picking context: this course's
// pages (Reference sections, PDF page text, notes) and study summaries scored against the question
// and the concept in hand; the best few go as `course-evidence.md`, each cited, within a budget.

export interface RetrievedPassage { notebookId: string; sectionId: string; conceptId?: string; title: string; source: string; text: string; score: number }

const STOP = new Set("the a an and or of to in is are be for on with as by that this it its at from what why how when which i my me do does can".split(" "));
const terms = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w));

export async function retrieveCourseEvidence(courseId: string, query: string, conceptId?: string, maxBytes = 40_000, top = 5): Promise<{ file: BundleFile | null; passages: RetrievedPassage[] }> {
  const want = new Set(terms(query));
  const course = (await db.entities.get(courseId)) as FolderEntity | undefined;
  const related = new Set([conceptId, ...(course?.data.course?.concepts?.find((c) => c.id === conceptId)?.related ?? [])].filter(Boolean) as string[]);
  const scored: RetrievedPassage[] = [];
  for (const nb of await courseNotebooks(courseId)) {
    for (const s of (await db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()) as SectionEntity[]) {
      if (s.deleted || s.data.orphaned) continue;
      const text = (s.data.html ? htmlText(s.data.html.body) : [s.data.pdf?.text ?? "", ...s.data.blocks.map((b) => ("text" in b ? b.text : ""))].join("\n")).trim();
      if (!text) continue;
      const words = terms(text);
      const hits = words.filter((w) => want.has(w)).length;
      const concept = s.data.html?.concept ?? s.data.tags?.find((t) => /^C\d/.test(t));
      const score = (want.size ? hits / Math.sqrt(words.length + 1) : 0) + (concept && related.has(concept) ? (concept === conceptId ? 2 : 1) : 0);
      if (score > 0) scored.push({ notebookId: nb.id, sectionId: s.id, ...(concept ? { conceptId: concept } : {}), title: s.data.title ?? nb.data.title, source: s.data.pdf ? `${s.data.pdf.name}, p. ${s.data.pdf.page}` : nb.data.title, text, score });
    }
  }
  for (const r of await courseStudy(courseId)) {
    if (!r.data.summary) continue;
    const hits = terms(r.data.summary).filter((w) => want.has(w)).length;
    const score = hits / 3 + (related.has(r.data.concept) ? 1 : 0);
    if (score > 0) scored.push({ notebookId: courseId, sectionId: "", conceptId: r.data.concept, title: `Your understanding of ${r.data.concept}`, source: "study record", text: r.data.summary, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const kept: RetrievedPassage[] = [];
  let bytes = 0;
  for (const p of scored.slice(0, top)) {
    const t = p.text.slice(0, Math.max(0, Math.min(8000, maxBytes - bytes - 300)));
    if (!t) break;
    kept.push({ ...p, text: t });
    bytes += t.length + 300;
  }
  if (!kept.length) return { file: null, passages: [] };
  const text = ["# Course evidence found for this question", "", "Passages from this course that bear on it, best first. Cite them by their heading when you use them.", "", ...kept.map((p, i) => `## [${i + 1}] ${p.title} — ${p.source}${p.conceptId ? ` (${p.conceptId})` : ""}\n\n${p.text}`)].join("\n");
  return { file: { path: "course-evidence.md", mime: "text/markdown", text }, passages: kept };
}
