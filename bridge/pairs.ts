// Questions and their answers in separate files (docs/developer/10-courses-and-pipeline.md, "Solutions in another file"):
// tut01qns.pdf / tut01ans_post.pdf, "MA1521 L1 Week 05 Mon qns.pdf" / "… solns.pdf",
// midterm23s1_qns.pdf / midterm23s1_answer_sheet_ans.pdf. Each file is broken down on its own; when
// the pages are made, a problem from the question file takes its worked solution from the answer
// file's copy of the same problem, and that copy is folded into it. Erasable TypeScript only.

import type { PageUnit } from "./pages.ts";

const ANSWER = /[\s_-]*(answer_sheet_ans(?:_v\d+)?|ans_with_comments|ans_post|answers?|solutions?|solns?|sols?|ans)$/i;
const QUESTION = /[\s_-]*(qns|qn|questions?)$/i;
const BLANK = /answer_sheet_blank$/i;

/** What a file is to pairing, and the name it shares with its partner. */
export function pairKey(path: string): { kind: "question" | "answer"; key: string } | null {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const stem = path.slice(slash + 1).replace(/\.[a-z0-9]+$/i, "");
  if (BLANK.test(stem)) return null;
  const key = (s: string) => dir + s.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (QUESTION.test(stem)) return { kind: "question", key: key(stem.replace(QUESTION, "")) };
  if (ANSWER.test(stem)) return { kind: "answer", key: key(stem.replace(ANSWER, "")) };
  return null;
}

/** answer file id → question file id, for files in the same folder with the same name otherwise. */
export function pairSources(sources: { id: string; path: string }[]): Map<string, string> {
  const questions = new Map<string, string>();
  const answers: [string, string][] = [];
  for (const s of sources) {
    const k = pairKey(s.path);
    if (k?.kind === "question") questions.set(k.key, s.id);
    else if (k?.kind === "answer") answers.push([k.key, s.id]);
  }
  const out = new Map<string, string>();
  for (const [key, id] of answers) {
    const q = questions.get(key);
    // Two answer files for one question file (ans_post and answer_sheet_ans): the first found pairs.
    if (q && ![...out.values()].includes(q)) out.set(id, q);
  }
  return out;
}

/** "Tutorial 5 Q2(b)", "Week 05 Mon Q4(a)", "Question 3" → "2b", "4a", "3". */
export function questionLabel(title?: string) {
  const m = title?.match(/\b(?:q|qn|question|ex(?:ercise)?|problem)\.?\s*(\d+)\s*(?:\(?([a-z]|[ivx]+)\)?)?(?![\w])/i);
  return m ? `${m[1]}${(m[2] ?? "").toLowerCase()}` : null;
}

/** A text's four-word shingles (lower case, LaTeX commands dropped); one shingle for a shorter text. */
export function shingles(s: string, n = 4): Set<string> {
  const w = s.toLowerCase().replace(/\\[a-z]+/g, " ").match(/[a-z0-9]+/g) ?? [];
  const out = new Set<string>();
  for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(" "));
  if (!out.size && w.length) out.add(w.join(" "));
  return out;
}

/** How much of the smaller shingle set the larger one contains, 0–1. */
export function shingleOverlap(x: ReadonlySet<string>, y: ReadonlySet<string>) {
  if (!x.size || !y.size) return 0;
  const [small, large] = x.size <= y.size ? [x, y] : [y, x];
  let n = 0;
  for (const s of small) if (large.has(s)) n++;
  return n / small.size;
}

/** How much of the smaller text the larger one contains (by four-word shingles), 0–1. */
export function overlap(a: string, b: string) {
  return shingleOverlap(shingles(a), shingles(b));
}

/** Shingles worked out once per text, for comparing one text with many. */
export function shingleCache() {
  const seen = new Map<string, Set<string>>();
  return (text: string) => {
    let sh = seen.get(text);
    if (!sh) seen.set(text, (sh = shingles(text)));
    return sh;
  };
}

/**
 * Joins each answer file to its question file: a question-file problem without a solution takes the
 * solution of the answer file's matching problem (same question number, or the same wording), and
 * that problem stops being a separate one. Units are changed in place; returns the copies folded away
 * (the units themselves: ids come from the quote, so a copy can share its question's id).
 */
export function joinAnswers(units: PageUnit[], pairs: Map<string, string>): Set<PageUnit> {
  const folded = new Set<PageUnit>();
  const sh = shingleCache();
  const overlap = (a: string, b: string) => shingleOverlap(sh(a), sh(b));
  for (const [answerId, questionId] of pairs) {
    const questions = units.filter((u) => u.sourceId === questionId && u.kind === "problem");
    const answers = units.filter((u) => u.sourceId === answerId && u.kind === "problem" && u.solution);
    const used = new Set<PageUnit>();
    for (const q of questions) {
      const label = questionLabel(q.title);
      const match =
        (label && answers.find((a) => !used.has(a) && questionLabel(a.title) === label && overlap(a.quote, q.quote) >= 0.3)) ||
        answers.find((a) => !used.has(a) && overlap(a.quote, q.quote) >= 0.6) ||
        (label && answers.filter((a) => !used.has(a) && questionLabel(a.title) === label).length === 1 ? answers.find((a) => !used.has(a) && questionLabel(a.title) === label) : undefined);
      if (!match) continue;
      used.add(match);
      folded.add(match);
      if (!q.solution) {
        q.solution = match.solution;
        q.solutionFrom = { sourceId: match.sourceId, sourceName: match.sourceName, page: match.page };
      }
    }
  }
  return folded;
}
