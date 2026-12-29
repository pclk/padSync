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
  const ambiguous = new Set<string>();
  const answers: [string, string][] = [];
  for (const s of sources) {
    const k = pairKey(s.path);
    if (k?.kind === "question") {
      if (questions.has(k.key)) ambiguous.add(k.key);
      questions.set(k.key, s.id);
    } else if (k?.kind === "answer") answers.push([k.key, s.id]);
  }
  const out = new Map<string, string>();
  for (const [key, id] of answers) {
    const q = questions.get(key);
    if (q && !ambiguous.has(key)) out.set(id, q);
  }
  return out;
}

// Keep the full exercise number, including nested parts. Never match a prefix of 01.10.
const LABEL = /\b(?:q|qn|question|ex(?:ercise)?|problem)\.?\s*(\d+(?:\.\d+)*)([a-z]|[ivx]+)?((?:\s*\((?:[a-z]|[ivx]+|\d+)\))*)(?!\w|\.\d)/i;
export function questionLabel(title?: string) {
  const m = title?.match(LABEL);
  if (!m) return null;
  const parts = [...m[3].matchAll(/\((\w+)\)/g)].map(x => x[1]);
  const first = m[2] || (/^[a-z]/i.test(parts[0] ?? "") ? parts.shift()! : "");
  return (m[1] + first + parts.map(p => "(" + p + ")").join("")).toLowerCase();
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

// Compare the actual statements. Shingles discard LaTeX commands, so even a very high
// overlap can hide a changed function, sign or operand. Normalize presentation only.
function statement(u: PageUnit) {
  const text = u.quote.trim().replace(/^[#*\s]+/, "");
  const heading = text.match(LABEL);
  const prefix = heading?.index === 0 ? heading[0] : "";
  const fromQuote = questionLabel(prefix);
  const fromTitle = questionLabel(u.title);
  const label = fromQuote ?? fromTitle;
  const conflict = !!(fromQuote && fromTitle && fromQuote !== fromTitle);
  const body = text.slice(prefix.length).replace(/^(?:[.:](?!\d)|\*{2}|\s)+|[.\s]+$/g, "")
    .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+/g, power => "^" + power.normalize("NFKC"))
    .normalize("NFC").replace(/[−–]/g, "-").replace(/′/g, "'")
    .replace(/\\(?:left|right|displaystyle)(?![a-zA-Z])|\\[,;! ]|\$|\\[()[\]]/g, "")
    .replace(/\\(sin|cos|tan|sec|csc|cot|lim|ln|log|exp)(?![a-zA-Z])/g, "$1")
    .replace(/\^\{(\d+)\}/g, "^$1")
    .replace(/\bmodulo\b/gi, "mod").replace(/\bintegers (?:Z|ℤ|\\mathbb\{Z\})$/, "integers");
  const tokens = body.match(/[\p{L}]+|\d+|[^\s]/gu) ?? [];
  return { u, label, conflict, key: tokens.length >= 3 ? JSON.stringify(tokens) : "" };
}

/** Only transfer a solution when the match is unique in both directions, across all
 * answer variants. Unmatched answers stay with their own question. Conflicting solutions
 * are withheld from both the writer and grading on these copies, never from the cache. */
export function joinAnswers(units: PageUnit[], pairs: Map<string, string>, warn?: (reason: string) => void): Set<PageUnit> {
  const folded = new Set<PageUnit>();
  const incomplete = new Set<PageUnit>();
  for (const u of units) {
    if (u.kind !== "problem" || !u.solution) continue;
    if (u.originalPage) {
      delete u.solution;
      continue;
    }
    // Some PDFs expose just the heading or a lead-in before an image of the working.
    const body = u.solution.trim().replace(/^[*#\s]*(?:solution|answer|ans)\b[*.:\s]*/i, "");
    if (!body || /^(?:by|using|applying|from|we (?:get|have|obtain))\b[^=\n]{0,100}[,:]$/i.test(body)) {
      warn?.(u.sourceName + ": withheld incomplete solution for " + (u.title || "a problem") + ". Check the source page.");
      incomplete.add(u);
      delete u.solution;
    }
  }
  for (const questionId of new Set(pairs.values())) {
    const questions = units.filter(u => u.sourceId === questionId && !u.originalPage && u.kind === "problem").map(statement);
    const answers = units.filter(u => pairs.get(u.sourceId) === questionId && u.kind === "problem" && (u.solution || incomplete.has(u))).map(statement);
    const matches = new Map<PageUnit, PageUnit[]>();
    for (const a of answers) {
      const possible = questions.filter(q => !a.conflict && !q.conflict && a.key && a.key === q.key &&
        (!a.label || !q.label || a.label === q.label));
      if (possible.length === 1) {
        const q = possible[0].u;
        if (incomplete.has(a.u)) { folded.add(a.u); continue; }
        const list = matches.get(q) ?? [];
        list.push(a.u);
        matches.set(q, list);
      } else if (a.conflict || (a.label && questions.some(q => q.label === a.label))) {
        warn?.(a.u.sourceName + ": withheld solution for " + (a.u.title || a.label) + " because the question number or wording conflicts or is ambiguous.");
        folded.add(a.u);
      }
    }
    for (const [q, copies] of matches) {
      if (copies.length !== 1) {
        warn?.(q.sourceName + ": multiple solutions for " + (q.title || "one problem") + ". Check the answer files.");
        for (const a of copies) delete a.solution;
        continue;
      }
      const [a] = copies;
      folded.add(a);
      if (!q.solution) {
        q.solution = a.solution;
        q.solutionLayout = a.solutionLayout;
        q.solutionFrom = { sourceId: a.sourceId, sourceName: a.sourceName, page: a.solutionPage ?? a.page };
      }
    }
  }
  return folded;
}
