// A section that comes back without what every section promises gets one more, short call for just
// the missing pieces (docs/developer/10-courses-and-pipeline.md, "A second look"): sentences left out for citing
// nothing, a picture talked about but not shown. The model sends
// only the new blocks and where they go, so what was already good stays word for word. Code keeps
// the result only when it closes gaps and loses nothing. Erasable TypeScript only (see lib.ts).

import type { Composed } from "./compose.ts";
import { fenceParts, proseOnly } from "./code-fences.ts";
import { hasAnswer } from "./practice-answers.ts";
import { needsPicture, sendsElsewhere } from "./self-contained.ts";

type Entry = Record<string, unknown>;
const list = (v: unknown) => (Array.isArray(v) ? (v as unknown[]) : []);
const row = (v: unknown) => (v && typeof v === "object" ? v : {}) as Entry;
const quoted = (s: string) => `"${s.replace(/\s+/g, " ").trim().slice(0, 100)}${s.trim().length > 100 ? "…" : ""}"`;

/** The student never sees that a long section was written in parts. */
const NAMES_A_PART = /\bthis part\b|\bpart \d+ of \d+\b/i;

const size = (c: Composed) => c.body.reduce((n, b) => n + ("text" in b && b.text ? b.text.length : 0) + ("question" in b && b.question ? b.question.length : 0), 0);

/** The words of an entry as the model wrote them, before anything was left out. */
function words(entry: Entry): string[] {
  const fields = [entry.preview, entry.prequestion, entry.watch, ...list(entry.recall), ...list(entry.body)].map(row);
  return fields.flatMap((f) => [f.text, f.question, f.hint, f.q, f.a].filter((x): x is string => typeof x === "string"));
}

type Check = { q: string; text: string };
const normalized = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim().replace(/[.?!]+$/, "");
const formulae = (s: string) => [...s.matchAll(/\\\((.*?)\\\)|\x60([^\x60]+)\x60/g)]
  .map(m => (m[1] ?? m[2]).replace(/\s+/g, ""));

/** Keep unrelated prompts with the same short answer (e.g. two false statements).
 * Identical givens and a non-trivial mathematical answer survive paraphrasing. */
export function repeatedCheck(a: Check, b: Check) {
  if (normalized(a.q) === normalized(b.q)) return true;
  const givens = formulae(a.q), answer = formulae(a.text);
  if (givens.join("").length >= 8 && answer.join("").length >= 3 &&
      JSON.stringify(givens) === JSON.stringify(formulae(b.q)) &&
      JSON.stringify(answer) === JSON.stringify(formulae(b.text))) return true;
  const words = (s: string) => new Set(normalized(s).match(/[\p{L}\d]+/gu));
  const left = words(a.q), right = words(b.q);
  return normalized(a.text) === normalized(b.text) && left.size >= 5 &&
    [...left].filter(w => right.has(w)).length >= Math.max(left.size, right.size) * 0.8 &&
    JSON.stringify(a.q.match(/[-+]?\d+/g)) === JSON.stringify(b.q.match(/[-+]?\d+/g));
}

export function duplicateRecall(made: Composed) {
  const seen: Check[] = [...(made.prequestion ? [made.prequestion] : []), ...made.guesses ?? []];
  return made.recall.flatMap((q, i) => {
    if (seen.some(prev => repeatedCheck(prev, q))) return [i];
    seen.push(q);
    return [];
  });
}

/** Compare the actual case, even when a new question changes its wording or
 * switches between a display matrix and inline code. Ignore short coincidences. */
export function reusedCase(question: string, seen: string[]) {
  const numbers = (s: string) => s.replaceAll("−", "-").match(/-?\d+(?:\.\d+)?/g) ?? [];
  const values = numbers(question);
  return seen.some(previous => {
    if (normalized(previous) === normalized(question)) return true;
    const other = numbers(previous);
    if (Math.min(values.length, other.length) < 4) return false;
    const [short, long] = values.length <= other.length ? [values, other] : [other, values];
    // A new prompt may add instructions after the same numerical problem.
    return new Set(short).size >= 3 && long.some((_, i) => short.every((n,j) => long[i+j] === n));
  });
}

/** Only insist on a full classification where the material actually
 * distinguishes all three outcomes for linear systems. */
export function outcomeGap(lesson: string, summary: string) {
  const branches = [/\b(?:inconsistent|no solutions?|there (?:is|are) none|contradict(?:ion|ory)|impossible row)\b|0\s*=\s*1/i,
    /\b(?:infinit(?:ely|e)|inf\.?\s+many|infinity)\b|∞/i, /\b(?:unique|exactly one|one solution)\b/i];
  if (!/\b(?:row reduc\w*|rref|pivots?|free variables?)\b/i.test(lesson) || !branches.every(r => r.test(lesson))) return false;
  const inverseSolve = /\binv\(/i.test(lesson) && /\binvertible square|square (?:and )?invertible/i.test(lesson);
  return (inverseSolve && (!/\bsquare\b/i.test(summary) || !/\b(?:invertible|nonsingular|non-singular)\b/i.test(summary))) ||
    !branches.every(r => r.test(summary)) ||
    !/\b(?:pivot\w*|free (?:variables?|columns?|parameters?)|rank|homogeneous|null ?space|kernel|nonzero solution)\b/i.test(summary);
}

/** Only report evidence and presentation faults, regardless of how the writer taught the topic. */
export function sectionFaults(entry: unknown, made: Composed, o: { dropped: string[]; pictures: boolean }): string[] {
  const out: string[] = [];
  const say = made.body.filter((b) => b.t === "say");
  for (const d of [...new Set(o.dropped)].slice(0, 12)) out.push(`Left out by the citation check: ${d.replace(/^[^:]+: /, "")}. Give the block again with a correct cite, in its place.`);
  const raw = row(entry);
  const incomplete = (q: unknown, a: unknown) => typeof q === "string" && !!q.trim() &&
    (typeof a !== "string" || !hasAnswer(q, a));
  for (const [i, b] of list(raw.body).map(row).entries()) {
    if (incomplete(b.question, b.text))
      out.push("Replace body block " + i + " in place. Keep the question and give the working and answer for every labelled part.");
  }
  if (list(raw.recall).map(row).some(r => incomplete(r.q, r.a)))
    out.push("Return the full recall list with replaceRecall:true. Give a complete answer for every question and subpart.");
  if (incomplete(row(raw.prequestion).q, row(raw.prequestion).a))
    out.push("Keep the prequestion and give the complete answer to every part.");
  for (const i of duplicateRecall(made))
    out.push("Replace recall " + i + " with a new application using different givens. Return the entire updated recall list with replaceRecall:true.");
  const dimensions = (s: string) => /\binner dimensions\b/i.test(s) && !/\bscalar\w*\b/i.test(s);
  if (say.some(b => /\bMATLAB\b/i.test(b.text)) && made.preview && dimensions(made.preview.text))
    out.push("Clarify the preview's dimension rule for MATLAB matrix multiplication. State its scope for nonscalar operands and distinguish scalar scaling.");
  const explanation = say.map(b => b.text).join("\n");
  if (made.preview && outcomeGap(explanation, made.preview.text))
    out.push("Complete the preview using the decision table in the reading. State the observable criterion and number of solutions for every case, preserving the scope and the inverse condition if taught.");
  for (const [i,b] of made.body.entries()) {
    if ("text" in b && /\b(?:faster and more accurate|always (?:faster|more accurate)|guarantees? (?:better|greater) accuracy)\b/i.test(proseOnly(b.text)) &&
        !/\b(?:not always|can be|usually|often|may be|no guarantee|not guaranteed|depends on)\b/i.test(b.text))
      out.push("Qualify the performance claim in body block " + i + ". Explain the actual operation avoided and why accuracy can vary. Replace that block in place.");
    if ("text" in b && fenceParts(b.text).some(p => p.code && /^\s*(?:>>|>>>)\s+\S/m.test(p.code)))
      out.push("Replace body block " + i + " with a self-contained script. Keep the explanation, define all inputs, name the result, and separate console output from commands. Use a %% heading for MATLAB.");
  }
  const said = words(row(entry)).map(s => proseOnly(s));
  for (const s of said.filter(sendsElsewhere).slice(0, 4)) out.push(`${quoted(s)} sends the student somewhere else. Say or show here what they would find there.`);
  for (const s of said.filter((x) => NAMES_A_PART.test(x)).slice(0, 2)) out.push(`${quoted(s)} names a part. The student sees one section: name the idea instead.`);
  if (o.pictures && !made.body.some((b) => b.t === "show")) {
    const about = say.find((b) => needsPicture(proseOnly(b.text)));
    if (about) out.push(`${quoted(about.text)} talks about a picture the student can't see. Show it just before, cropped.`);
  }
  return out;
}

/** The draft with its blocks numbered, and what to put right, as the writer sees it. */
export function draftFor(entry: unknown, faults: string[]) {
  const e = row(entry);
  return { fix: faults, ...e, body: list(e.body).map((b, n) => ({ n, ...row(b) })) };
}

export function secondLookPrompt(file: string, draft: string, flexible=false) {
  return [
    "",
    `This is a second look at sections you already wrote. \`${draft}\` has each one, its blocks numbered with \`n\`, and in \`fix\` what it still lacks. \`${file}\` has the same evidence as before.`,
    "Send only what puts `fix` right, following every rule above. Everything else in the draft stays as it is, so don't send it again.",
    "- `body`: the new blocks. Each has `at`, the `n` of the block it goes before (leave `at` out for the end), and `instead: true` when it takes that block's place.",
    "- `preview`, `prequestion`, `watch`, `recall`: only when `fix` is about them.",
    "If something in `fix` has no place in this topic, or its sources can't support it, leave it. A section with nothing to add has an empty `body`.",
    'Write `out/composed.json`: `{ "' + (flexible ? "R1" : "C5.1") + '": { "body": [ {"at":3,"t":"say","text":"…","cite":["s1"]} ] }, … }`, one entry per section in the draft.',
  ].join("\n");
}

/** The draft with the new blocks in their places. */
export function mergeSecondLook(entry: unknown, fix: unknown): Entry {
  const e = row(entry), f = row(fix);
  const body = list(e.body);
  const before = new Map<number, Entry[]>();
  const replaced = new Set<number>();
  for (const x of list(f.body).map(row)) {
    const { at, instead, ...block } = x;
    if (block.question) block.uncertain = true;
    const place = Number.isInteger(at) && (at as number) >= 0 && (at as number) < body.length ? (at as number) : body.length;
    if (instead === true && place < body.length) replaced.add(place);
    before.set(place, [...(before.get(place) ?? []), block]);
  }
  const fixed = list(f.recall).map(r => ({ ...row(r), uncertain: true }));
  const recall = f.replaceRecall === true && fixed.length >= list(e.recall).length
    ? fixed : [...list(e.recall), ...fixed];
  return {
    ...e,
    ...Object.fromEntries((["preview", "watch"] as const).flatMap((k) => (f[k] ? [[k, f[k]]] : []))),
    ...(f.prequestion ? { prequestion: { ...row(f.prequestion), uncertain: true } } : {}),
    body: [...body.flatMap((b, i) => [...(before.get(i) ?? []), ...(replaced.has(i) ? [] : [b])]), ...(before.get(body.length) ?? [])],
    recall,
  };
}

/** Whether the second version is worth having: fewer gaps, and nothing the first one taught is gone. */
export const better = (was: { made: Composed; faults: string[] }, now: { made: Composed; faults: string[] }) =>
  now.faults.length < was.faults.length && size(now.made) >= size(was.made) * 0.9 && now.made.body.length >= was.made.body.length - 1;
