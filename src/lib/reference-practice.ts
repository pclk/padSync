import { shingleOverlap, shingles } from "../../bridge/pairs";
import { db } from "./db";
import { writePosition } from "./position";
import { courseNotebooks } from "./sources";
import type { SectionEntity } from "./types";

// A problem on the weekly Reference that is also on an imported problem sheet (FT-035) is worked on
// its sheet's page (FT-036): one source of truth for its ink. The Reference finds the sheet's page
// by the problem's wording and offers "Work on it on its sheet", which opens that page, so whatever
// is written there is that page's, seen from the sheet and from the Reference alike. A problem with
// no sheet is annotated on the Reference itself, which keeps its ink across regenerations
// (sections keep their ids by data-concept). The binding is worked out when the page is shown, so a
// sheet imported after the Reference was made is found too, and a regenerated Reference keeps it.

export interface OriginRef { notebookId: string; sectionId: string; unitId?: string }

/** A problem page of a sheet: its question's wording. */
export interface SheetProblem { notebookId: string; sectionId: string; label: string; text: string }

/** A problem shown on the Reference: its unit, its title line and its wording. */
export interface ReferenceProblem { unitId: string; title: string; text: string }

/** The problem pages among a notebook's sections (kind "problem", their question's text). */
export function sheetProblems(sections: SectionEntity[]): SheetProblem[] {
  return sections
    .filter((s) => !s.deleted && s.data.kind === "problem")
    .map((s) => ({
      notebookId: s.notebookId,
      sectionId: s.id,
      label: (s.data.title ?? "").replace(/^Q/i, ""),
      text: s.data.blocks.map((b) => (b.type === "markdown" ? b.text : "")).join("\n").trim(),
    }))
    .filter((p) => p.text.length > 0);
}

/** Every problem page in the course's notebooks. */
export async function courseSheetProblems(courseId: string): Promise<SheetProblem[]> {
  const out: SheetProblem[] = [];
  for (const nb of await courseNotebooks(courseId)) {
    out.push(...sheetProblems((await db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()) as SectionEntity[]));
  }
  return out;
}

/** How much of the wording two problems must share to be the same one. */
export const SAME_PROBLEM = 0.5;

/**
 * Each Reference problem's sheet page: the one sharing the most of its wording (≥ SAME_PROBLEM),
 * a page used once. Problems with none aren't in the map.
 */
export function matchOrigins(problems: ReferenceProblem[], sheets: SheetProblem[]): Map<string, OriginRef> {
  const out = new Map<string, OriginRef>();
  const used = new Set<string>();
  const sheetShingles = sheets.map((s) => shingles(s.text));
  for (const p of problems) {
    const mine = shingles(p.text);
    let best = -1, score = 0;
    sheets.forEach((s, i) => {
      if (used.has(s.sectionId)) return;
      const x = shingleOverlap(mine, sheetShingles[i]);
      if (x > score) { best = i; score = x; }
    });
    if (best >= 0 && score >= SAME_PROBLEM) {
      used.add(sheets[best].sectionId);
      out.set(p.unitId, { notebookId: sheets[best].notebookId, sectionId: sheets[best].sectionId, unitId: p.unitId });
    }
  }
  return out;
}

/** The problems a rendered Reference page shows (.problem[data-unit]): title and wording. */
export function readReferenceProblems(root: ParentNode): ReferenceProblem[] {
  return [...root.querySelectorAll<HTMLElement>(".problem[data-unit]")].map((el) => ({
    unitId: el.dataset.unit!,
    title: el.querySelector(".qtitle")?.textContent?.trim() ?? "",
    // The question only: not its solution, nor where it's cited from.
    text: [...el.querySelectorAll(":scope > blockquote, :scope > figure blockquote, :scope > p:not(.qtitle):not(.cite)")].map((x) => x.textContent ?? "").join("\n").trim(),
  }));
}

/** Where opening a problem's sheet page goes: that notebook, scrolled to that page. */
export function openOrigin(ref: OriginRef, here: string, navigate: (href: string) => void) {
  if (ref.notebookId === here) {
    document.querySelector(`[data-section-id="${CSS.escape(ref.sectionId)}"]`)?.scrollIntoView({ block: "start" });
    return;
  }
  writePosition(ref.notebookId, { sectionId: ref.sectionId, offsetY: 0 });
  navigate(`/notebook?id=${encodeURIComponent(ref.notebookId)}`);
}
