import { questionLabel, shingleOverlap, shingles } from "../../bridge/pairs";
import { SCREEN_HEIGHT, type SectionData, type SpaceSize } from "./types";

// A problem sheet as a writable scratchpad (FT-035): the sheet's text split into its questions
// (Q1, Question 2, Problem 3, "4." or "5)" at the start of a line; sub-parts (a), (b) kept with their
// question, or split out with the question's stem), each matched to its worked solution from the
// solution PDF by label (bridge/pairs.ts questionLabel) and, failing that, by shared wording. Each
// becomes a section to write on — the question, then room to work — with its solution kept
// behind Reveal.

export interface SheetQuestion {
  /** "1", "2a": the label solutions are matched by. */
  label: string;
  /** What the sheet shows for it, the stem first for a split-out part. */
  prompt: string;
  /** 1-based pages it's on. */
  pages: number[];
}

export interface ScratchpadDraft extends SheetQuestion {
  solution?: string;
  /** How sure the pairing is: 1 matched by label, the shared wording otherwise; 0 none. */
  confidence: number;
  matchedBy: "label" | "wording" | "none";
  /** Which of the solution sheet's pieces (splitSolutions) it took. */
  solutionIndex?: number;
}

/** The solution sheet split the way the questions were (by part when they are). */
export function splitSolutions(questions: SheetQuestion[], solutionPages: { text: string }[]): SheetQuestion[] {
  return splitProblemSheet(solutionPages, { splitParts: questions.some((q) => /[a-z]$/.test(q.label)) });
}

/** A question's number (and sub-part) at the start of a line, and where its text starts. */
const START = /^\s*(?:(?:question|qn|q|problem|exercise|ex)\.?\s*(\d+)\s*(?:\(([a-z]|[ivx]+)\))?|(\d+)\s*[.)](?!\d)\s*(?:\(([a-z]|[ivx]+)\))?)\s*[:.)-]?\s*/i;
const PART = /^\s*\(([a-z]|[ivx]{1,4})\)\s+/i;

/** The sheet's pages as questions, in order. `splitParts`: (a), (b) … as questions of their own. */
export function splitProblemSheet(pages: { text: string }[], o: { splitParts?: boolean } = {}): SheetQuestion[] {
  const out: (SheetQuestion & { stem?: string })[] = [];
  let current: (SheetQuestion & { stem?: string }) | null = null;
  pages.forEach((p, i) => {
    for (const raw of p.text.split(/\n/)) {
      const line = raw.replace(/\s+$/, "");
      const m = START.exec(line);
      if (m) {
        const n = m[1] ?? m[3];
        const part = (m[2] ?? m[4] ?? "").toLowerCase();
        // "2. (a) …" with parts kept together: question 2, its text starting at "(a)".
        const rest = line.slice(m[0].length);
        current = o.splitParts || !part ? { label: `${n}${part}`, prompt: rest, pages: [i + 1] } : { label: n, prompt: `(${part}) ${rest}`, pages: [i + 1] };
        out.push(current);
        continue;
      }
      const part = o.splitParts && current ? PART.exec(line) : null;
      if (part && current) {
        const top = current.label.replace(/[a-z]+$/, "");
        const stem = current.label === top ? current.prompt.trim() : (current.stem ?? "");
        // The first part takes the question's own text as its stem; the question itself goes.
        if (current.label === top) out.pop();
        current = { label: `${top}${part[1].toLowerCase()}`, stem, prompt: line.slice(part[0].length), pages: [i + 1] };
        out.push(current);
        continue;
      }
      if (!current) continue; // a title or instructions before the first question
      current.prompt += `\n${line}`;
      if (!current.pages.includes(i + 1)) current.pages.push(i + 1);
    }
  });
  return out.map(({ stem, ...q }) => ({ ...q, prompt: `${stem ? `${stem}\n\n` : ""}${q.prompt}`.trim() })).filter((q) => q.prompt.length > 0);
}

/**
 * Each question with its solution: the solution sheet split the same way and matched by label;
 * a question whose label found none takes the unclaimed solution sharing the most of its wording
 * (≥ 0.3), else none.
 */
export function pairQuestionSolutions(questions: SheetQuestion[], solutionPages: { text: string }[]): ScratchpadDraft[] {
  const answers = splitSolutions(questions, solutionPages);
  const used = new Set<number>();
  const byLabel = new Map<string, number>();
  answers.forEach((a, i) => { if (!byLabel.has(a.label)) byLabel.set(a.label, i); });
  const drafts: ScratchpadDraft[] = questions.map((q) => {
    const i = byLabel.get(q.label) ?? byLabel.get(questionLabel(`Q${q.label}`) ?? "");
    if (i !== undefined && !used.has(i)) {
      used.add(i);
      return { ...q, solution: answers[i].prompt, confidence: 1, matchedBy: "label", solutionIndex: i };
    }
    return { ...q, confidence: 0, matchedBy: "none" };
  });
  for (const d of drafts.filter((x) => x.matchedBy === "none")) {
    const mine = shingles(d.prompt);
    let best = -1, score = 0;
    answers.forEach((a, i) => {
      if (used.has(i)) return;
      const s = shingleOverlap(mine, shingles(a.prompt));
      if (s > score) { best = i; score = s; }
    });
    if (best >= 0 && score >= 0.3) {
      used.add(best);
      Object.assign(d, { solution: answers[best].prompt, confidence: Math.round(score * 100) / 100, matchedBy: "wording" as const, solutionIndex: best });
    }
  }
  return drafts;
}

/** Room to work below each question: about a screen's worth (640 px). */
export const WORKING_SPACE: SpaceSize = "l";

/** The notebook's sections: the question, room to work, the solution kept behind Reveal. */
export function scratchpadSections(drafts: ScratchpadDraft[], source?: { attachmentId: string; name: string }): Omit<SectionData, "order" | "createdAt">[] {
  return drafts.map((d): Omit<SectionData, "order" | "createdAt"> => ({
    kind: "problem",
    title: `Q${d.label}`,
    template: "dots",
    minHeight: SCREEN_HEIGHT,
    blocks: [{ type: "markdown", text: d.prompt }, { type: "space", size: WORKING_SPACE }],
    // Empty when none was paired: shown as "No solution paired", and can be added later.
    solution: d.solution ?? "",
    ...(source ? { sources: [{ attachmentId: source.attachmentId, name: source.name, pages: d.pages }] } : {}),
  }));
}
