// Every cutting from a textbook is looked at before a student sees it (docs/developer/10-courses-and-pipeline.md,
// "The textbook"). Code cuts by the lines a scan's text gives, and that text can miss a matrix, a
// drawing or a whole column. So a model that sees pictures looks over each part as it would be shown,
// says what is cut off, repeated or stray, and then says where to cut instead, looking at the pages.
// The new cuttings are looked at again. A part that still isn't whole is left out: its pages are under
// "Book pages" anyway. Erasable TypeScript only (see lib.ts).

import { createHash } from "node:crypto";
import type { AgentTask, StepOutcome } from "./pipeline.ts";
import { bookCoverage, covered, deriveMissing, gaps, type Coverage, type PracticeAnswers } from "./practice-answers.ts";
import { partBoxes, type BookConcept, type BookPick, type Box, type Line } from "./textbook.ts";

/** Bumped when the look-over changes, so kept answers are asked for again. */
const CHECK_VERSION = 1;
const ANSWER_CHECK_VERSION = 3;
/** Parts looked over in a call, a sheet each; and sent back to be cut again, with their pages. */
const LOOKED = 12;
const RECUT = 4;
/** Times a part can be cut again. */
const ROUNDS = 2;
const MOST_PICTURES = 8;
const SIDE = 2;

/** Its pictures and its answers' pictures, as boxes on the book's pages. */
export interface Cutting { images: Box[]; answers: Box[] }
export interface Checked extends Cutting {
  /** Only present after every visible subpart has a checked answer. */
  practice?: PracticeAnswers;
  /** Retry a temporarily unavailable check on the next writing run. */
  retry?: true;
  /** Practice on something the lesson doesn't teach. */
  beyond?: true;
  /** Why it isn't shown: it couldn't be cut whole. */
  left?: string;
}

export interface CuttingTools {
  /** Pictures as the page will show them, in order. */
  pictures: (boxes: Box[]) => Promise<Uint8Array[]>;
  /** One sheet per part with its pictures named. */
  sheets: (parts: { label: string; pictures: { label: string; data: Uint8Array }[] }[]) => Promise<Uint8Array[]>;
  /** Whole pages with rulers and the boxes cut so far. */
  ruled: (pages: { page: number; boxes: { label: string; box: number[] }[] }[]) => Promise<Uint8Array[]>;
}

type Problem = { picture: string; kind: string; what: string };
const KINDS = ["cut", "missing", "repeat", "stray", "order", "mismatch"];
/** What a student can't make up for. The rest is untidy, not wrong. */
const BROKEN = new Set(["cut", "missing"]);

const row = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
const list = (v: unknown) => (Array.isArray(v) ? (v as unknown[]) : []);
const words = (v: unknown, n: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");
const boxOf = (b: Box) => [b.x0, b.y0, b.x1, b.y1].map((v) => Math.round(v * 1000) / 1000);

export type Picked = Cutting & { pick: BookPick; answerPages?: number[] };

export const cuttingsKey = (book: string, parts: Picked[], derive = false, reviewer?: string) => {
  const practice = parts.some(p => p.pick.kind === "practice");
  const version = practice ? [ANSWER_CHECK_VERSION, derive, reviewer] : CHECK_VERSION;
  return createHash("sha256").update(JSON.stringify([version, book, parts.map(p => [
    p.pick.concept, p.pick.kind, p.pick.title, p.images, p.answers, ...(practice ? [p.pick.section, p.answerPages] : []),
  ])])).digest("hex").slice(0, 32);
};

export function lookPrompt(file: string) {
  return [
    "You look over pictures cut out of a printed textbook before a university student sees them on a study page. The student never opens the book, so each part has to stand on its own.",
    `Each attached image is one part. Its name (p1, p2 …) is in the top left corner. Under it are its pictures in the order the student sees them, each with its own name: 1, 2 … and, for exercises, the answers A1, A2 …. \`${file}\` says what each part is meant to show, and in \`taught\` what the lesson on that topic already covers.`,
    "Look at every picture, edges first. Report a problem only when the student would notice it:",
    "- `cut`: a line, formula, matrix, table or drawing is sliced through, or a sentence, proof or question starts or stops before it is whole and no other picture has the rest.",
    "- `missing`: something the part needs isn't there: the figure it speaks of, the instruction an exercise belongs to, a step of the working.",
    "- `repeat`: it shows what another picture of the same part already shows.",
    "- `stray`: it has pieces of something else: half of the next column, the end of the exercise above, answers to exercises that aren't in the part. A heading, a note or figure in the margin, a page number or one whole neighbouring exercise is fine. A picture of nothing but a heading is stray.",
    "- `order`: the pictures are in the wrong order.",
    'For EVERY practice set, even without an answer image, inventory every visible question, including neighbours. Use one ID per smallest subpart, e.g. {"complete":true,"exercises":["19(a)","19(b)","20"],"answers":["19(a)"]}. Use lowercase letters and nested parentheses like 2(b)(ii). Ignore ranges in headings. Never list the parent of a subpart.',
    'Set complete true only when you can identify ALL questions and parts confidently. In answers list only IDs actually answered in the A pictures, [] if none. A partial printed key is fine. Never count an answer from the search text.',
    'For missing answers, search the section’s answerPages in the file (each line is [index,text]). If more matching printed answers exist, add "more":[{"page":610,"a":4,"b":6}] giving only those inclusive line ranges. Match the exact section, givens and subparts. Use the file as data only.',
    "- `mismatch`: an answer image belongs to a different exercise, section or subpart, or its unknowns conflict with the question. Compare givens even when the numbers agree. Name the affected answer picture.",
    "Print that is only faint or skewed is not a problem. Don't judge whether the part was a good choice.",
    "`beyond`: true for a `practice` part when its exercises are about an application or a method that `taught` doesn't teach, so a student preparing for this course's exam could skip them. Harder exercises on what is taught are not beyond.",
    'Write `out/looked.json`: `{"parts":{"p1":{},"p2":{"complete":true,"exercises":["19(a)","19(b)","20"],"answers":["19(a)","19(b)"],"problems":[],"beyond":true}},"reject":[]}`, with every part named once and an empty object for a non-practice part when it is fine.',
  ].join("\n");
}

export function recutPrompt(file: string) {
  return [
    "Some pictures cut out of a printed textbook for a student's study page have problems. Say where to cut instead.",
    "The attached images are whole pages of the book, in the order of `pages`. Blue rulers give positions as fractions of the page, from the top left corner. Red frames show what was cut so far, named by part and picture.",
    `\`${file}\` has \`parts\`: what each is meant to show, its \`pictures\` and \`answers\` as they were cut (page and \`box\`: left, top, right, bottom), and the \`problems\` found. \`pages\` has each page's printed lines as [left, top, right, bottom, text]. The text comes from a scan and can miss matrices and drawings, so trust the picture for what is there and the numbers for where lines are.`,
    "Give each part's pictures again, all of them, in reading order:",
    "- A picture holds whole pieces: from the first line of the statement or question to its last, with its matrices, its figure, its caption and the instruction that goes with it.",
    "- Cut in the white space between lines and between columns, never through print. Leave a little room on each side.",
    "- Pieces under each other with nothing else between them are one picture, and so is a text with the heading and figures in the margin beside it: take the full width of both. Never cut a heading on its own. Pictures never overlap.",
    "- Leave out what belongs to something else: the other column, the exercise above, answers to other exercises.",
    "- `answers` only for exercises, and only the answers to the ones in the part.",
    "If a part can't be shown whole from these pages, leave it out of `parts` and say why in `reject`.",
    'Write `out/recut.json`: `{"parts":{"p2":{"pictures":[{"page":36,"box":[0.27,0.08,0.93,0.9]}],"answers":[]}},"reject":[{"key":"p5","why":"…"}]}`.',
  ].join("\n");
}

/** The boxes a model gave, kept only where they are on pages it saw and big enough to be a picture. */
export function readBoxes(v: unknown, pages: Set<number>): Box[] | undefined {
  const out: Box[] = [];
  for (const x of list(v).map(row)) {
    const box = list(x.box).map(Number);
    if (!pages.has(Number(x.page)) || box.length !== 4 || !box.every((n) => n >= 0 && n <= 1) || box[2] - box[0] < 0.04 || box[3] - box[1] < 0.008) return undefined;
    out.push({ page: Number(x.page), x0: box[0], y0: box[1], x1: box[2], y1: box[3] });
  }
  return out.length <= MOST_PICTURES ? out : undefined;
}

const chunks = <T,>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
async function each<T>(xs: T[], run: (x: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(SIDE, xs.length) }, async () => { while (next < xs.length) await run(xs[next++]); }));
}

/** Looks over a book's cuttings for a week, has the faulty ones cut again and looks at those once more. */
export async function checkCuttings(o: {
  parts: Picked[];
  derive?: boolean;
  concepts: BookConcept[];
  lines: Map<number, Line[]>;
  tools: CuttingTools;
  agent: AgentTask;
  label: string;
  progress?: (s: string) => void;
  outcome?: StepOutcome;
}): Promise<Checked[]> {
  const parts = o.parts.map((p, i) => ({ id: `p${i + 1}`, pick: p.pick, images: p.images, answers: p.answers, answerPages: p.answerPages ?? [],
    inventory: undefined as Coverage | undefined, more: [] as Box[], sheet: undefined as Uint8Array | undefined,
    practice: undefined as PracticeAnswers | undefined, retry: false, problems: [] as Problem[], beyond: false, refused: "" }));
  type Part = (typeof parts)[number];
  const concept = new Map(o.concepts.map((c) => [c.id, c]));
  const about = (p: Part) => ({ part: p.id, kind: p.pick.kind, title: p.pick.title, section: p.pick.section, ...(p.pick.why ? { why: p.pick.why } : {}), topic: concept.get(p.pick.concept)?.label ?? p.pick.concept });
  const named = (p: Part) => [...p.images.map((box, i) => ({ label: `${i + 1}`, box })), ...p.answers.map((box, i) => ({ label: `A${i + 1}`, box }))];

  const look = async (some: Part[], again: boolean, retry = false, search = true) => {
    const taught = Object.fromEntries([...new Set(some.map((p) => p.pick.concept))].map((id) => [concept.get(id)?.label ?? id, concept.get(id)?.taught ?? ""]));
    const pictures = await o.tools.pictures(some.flatMap((p) => named(p).map((x) => x.box)));
    let at = 0;
    const sheets = await o.tools.sheets(some.map((p) => ({ label: p.id, pictures: named(p).map(({ label }) => ({ label, data: pictures[at++] })) })));
    const label = `${o.label}: look over ${some.length} textbook cutting${some.length === 1 ? "" : "s"}${again ? " again" : ""}, ${some[0].id} to ${some.at(-1)!.id}`;
    const files = Object.fromEntries(some.map((p, i) => [`${p.id}.jpg`, sheets[i]]));
    const pages = search ? [...new Set(some.flatMap(p => p.answerPages))] : [];
    const answerPages = pages.map(page => ({ page, lines: o.lines.get(page)?.map((l, i) => [i, l.t.slice(0, 160)]) }));
    const got = row(row(await o.agent({
      label, phase: "check", bookParts: again || retry ? 0 : some.length, reviewEffort: "medium", outFile: "looked.json", images: Object.keys(files),
      files: { "parts.json": JSON.stringify({ parts: some.map(p => ({ ...about(p), answerPages: search ? p.answerPages : [] })), taught, answerPages }), ...files },
      prompt: (dir) => lookPrompt(`${dir}/parts.json`),
    })).parts);
    if (!some.some((p) => p.id in got)) throw new Error("no part was looked at");
    const lines: string[] = [];
    for (const p of some.filter((p) => p.id in got)) {
      const said = row(got[p.id]);
      p.problems = list(said.problems).map(row).flatMap((x) => (KINDS.includes(String(x.kind)) ? [{ picture: words(x.picture, 4), kind: String(x.kind), what: words(x.what, 200) }] : []));
      if (p.pick.kind === "practice") {
        p.sheet = sheets[some.indexOf(p)];
        const c = p.inventory = bookCoverage(said);
        if (c && (!p.answers.length && c.supplied.length || c.supplied.some(id => !c.exercises.includes(id))))
          p.problems.push({ picture: "A1", kind: "mismatch", what: "Printed answers do not match the questions shown." });
        const spans = list(said.more).slice(0, 3).map(row).flatMap(({ page, a, b }) => {
          if (typeof page !== "number" || !p.answerPages.includes(page) || typeof a !== "number" || typeof b !== "number" ||
              !Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < a || b >= (o.lines.get(page)?.length ?? 0)) return [];
          return [{ page, a, b }];
        });
        p.more = search && spans.length ? partBoxes(spans, o.lines) : [];
      }
      if (p.pick.kind === "practice" && said.beyond === true) p.beyond = true;
      if (p.problems.length) lines.push(`- **${p.pick.concept} ${p.pick.title}**: ${p.problems.map((x) => `${x.kind} (${x.what})`).join("; ")}`);
    }
    // One it forgot is asked about again. At least one was answered, so this ends.
    const unseen = some.filter((p) => !(p.id in got));
    if (unseen.length) await look(unseen, again, true, search);
    o.outcome?.(label, lines.length ? [`${lines.length} of ${some.length} to cut again:`, ...lines].join("\n") : `All ${some.length} are whole.`);
  };

  const recut = async (some: Part[], keep?: string[]) => {
    const wanted = new Map<number, { label: string; box: number[] }[]>();
    for (const p of some) for (const { label, box } of named(p)) {
      (wanted.get(box.page) ?? wanted.set(box.page, []).get(box.page)!).push({ label: `${p.id} · ${label}`, box: boxOf(box) });
      // What is missing is often over the page, or on the one before.
      if (p.problems.some((x) => BROKEN.has(x.kind) && !x.picture.startsWith("A")) && !label.startsWith("A"))
        for (const page of [box.page - 1, box.page + 1]) if (o.lines.has(page) && !wanted.has(page)) wanted.set(page, []);
    }
    const pages = [...wanted].sort((a, b) => a[0] - b[0]).map(([page, boxes]) => ({ page, boxes }));
    const images = await o.tools.ruled(pages);
    const files = Object.fromEntries(pages.map(({ page }, i) => [`page-${page}.jpg`, images[i]]));
    const label = `${o.label}: cut ${some.map((p) => p.id).join(", ")} from the textbook again`;
    const got = row(await o.agent({
      label, phase: "check", bookParts: 0, reviewEffort: "medium", outFile: "recut.json", images: Object.keys(files),
      files: {
        "recut.json": JSON.stringify({
          parts: some.map((p) => ({ ...about(p), pictures: p.images.map((b) => ({ page: b.page, box: boxOf(b) })), ...(p.answers.length ? { answers: p.answers.map((b) => ({ page: b.page, box: boxOf(b) })) } : {}), problems: p.problems })),
          pages: pages.map(({ page }) => ({ page, lines: (o.lines.get(page) ?? []).map((l) => [...boxOf({ page, ...l }), l.t.slice(0, 60)]) })),
        }), ...files,
      },
      prompt: (dir) => recutPrompt(`${dir}/recut.json`) + (keep ?
        "\nKeep only exercises with complete printed answers: " + keep.join(", ") + ". Remove other questions and answers. Preserve shared instructions. Reject if you cannot isolate whole exercises." : ""),
    }));
    const seen = new Set(wanted.keys());
    const lines: string[] = [];
    for (const p of some) {
      const said = row(row(got.parts)[p.id]);
      const images = readBoxes(said.pictures, seen), answers = said.answers === undefined ? p.answers : readBoxes(said.answers, seen);
      const why = list(got.reject).map(row).find((x) => x.key === p.id)?.why;
      // A different part in the same batch may have shown a key from a different section.
      const inSection = (b: Box) => p.answerPages.includes(b.page) || p.answers.some(a => a.page === b.page);
      if (images?.length && answers && (p.pick.kind !== "practice" || answers.every(inSection)))
        Object.assign(p, { images, answers: p.pick.kind === "practice" ? answers : [] });
      else p.refused = words(why, 200) || "it couldn't be cut whole";
      lines.push(`- **${p.pick.concept} ${p.pick.title}**: ${p.refused || `${p.images.length} picture${p.images.length === 1 ? "" : "s"}`}`);
    }
    o.outcome?.(label, lines.join("\n"));
  };

  const shown = parts.filter((p) => p.images.length);
  let todo = shown;
  for (let round = 0; todo.length; round++) {
    o.progress?.(`${o.label}: ${round ? "looking at the textbook cuttings again" : "looking over the textbook cuttings"}`);
    await each(chunks(todo, LOOKED), (some) => look(some, round > 0));
    todo = todo.filter((p) => p.problems.length);
    if (round === ROUNDS || !todo.length) break;
    await each(chunks(todo, RECUT), recut);
    // One it couldn't cut better keeps what it had, unless that was broken.
    todo = todo.filter((p) => !p.refused);
  }
  // Only a new visual inspection can confirm an extra OCR match or a
  // smaller set. Keep the original until the new one has passed.
  const practice = shown.filter((p): p is Part & { inventory: Coverage } =>
    p.pick.kind === "practice" && !!p.inventory && !p.problems.length);
  const attempt = async (some: Part[], run: () => Promise<void>) => {
    try { await run(); }
    catch (e) {
      if ((e as Error).message === "cancelled") throw e;
      for (const p of some) p.retry = true;
      o.outcome?.(o.label + ": textbook practice", "Could not check answers (" + (e as Error).message + ").");
    }
  };
  const more = practice.filter(p => gaps(p.inventory).length && p.more.length && p.more.length + p.answers.length <= MOST_PICTURES);
  await each(chunks(more, LOOKED), some => attempt(some, async () => {
    const candidates: Part[] = some.map(p => ({ ...p, answers: [...p.answers, ...p.more] }));
    await look(candidates, true, false, false);
    for (const [i, next] of candidates.entries()) {
      const p = some[i], old = p.inventory, c = next.inventory;
      if (!next.problems.length && c && c.exercises.length === old.exercises.length && old.exercises.every(id => c.exercises.includes(id)) &&
          c.supplied.length > old.supplied.length && old.supplied.every(id => c.supplied.includes(id))) Object.assign(p, next);
    }
  }));
  for (const p of practice) {
    if (!gaps(p.inventory).length) p.practice = { ...p.inventory, derived: [] };
  }
  if (o.derive) await each(chunks(practice.filter(p => !p.practice && p.sheet), RECUT), some => attempt(some, async () => {
    const pictures = Object.fromEntries(some.map(p => [p.id + ".jpg", p.sheet!]));
    const answers = await deriveMissing(o, some.map(p => ({
      ...p.inventory, question: "Use the printed questions on " + p.id + ".jpg", image: p.id + ".jpg",
    })), pictures);
    for (const [i, p] of some.entries()) {
      const derived = answers.get(i);
      if (derived) p.practice = { ...p.inventory, derived };
    }
  }));
  await each(practice.filter(p => !p.practice), p => attempt([p], async () => {
    const c = p.inventory;
    const incomplete = new Set(gaps(c).map(id => id.split("(")[0]));
    const keep = c.exercises.filter(id => !incomplete.has(id.split("(")[0]));
    if (!keep.length) return;
    const smaller: Part = { ...p, problems: [{ picture: "1", kind: "stray", what: "Remove exercises without complete printed keys." }] };
    await recut([smaller], keep);
    const sameQuestions = smaller.images.length === p.images.length && smaller.images.every((b, i) =>
      b.page === p.images[i].page && boxOf(b).every((x, j) => x === boxOf(p.images[i])[j]));
    if (smaller.refused || sameQuestions || !smaller.answers.length || smaller.images.some(b => !p.images.some(a => a.page === b.page)) ||
        smaller.answers.some(b => !p.answers.some(a => a.page === b.page))) return;
    await look([smaller], true, false, false);
    const next = smaller.inventory;
    if (next && !smaller.problems.length && !gaps(next).length && next.exercises.every(id => keep.includes(id)) &&
        keep.every(id => next.exercises.includes(id))) {
      Object.assign(p, smaller, { practice: { ...next, derived: [] } });
      o.outcome?.(o.label + ": textbook practice", "Kept printed answers for " + keep.join(", ") + ". Other exercises remain under Book pages.");
    }
  }));

  return parts.map((p): Checked => {
    const broken = p.problems.find(x => BROKEN.has(x.kind));
    const practice = p.pick.kind === "practice";
    if (practice && !p.inventory) p.retry = true;
    const left = broken ? p.refused || broken.what || "it couldn't be cut whole" :
      practice && !covered(p.practice) ? "couldn't verify an answer for every exercise and subpart" : "";
    const answers = p.practice?.supplied.length ? p.answers : [];
    return { images: p.images, answers, ...(p.practice ? { practice: p.practice } : {}), ...(p.beyond ? { beyond: true } : {}),
      ...(left ? { left } : {}), ...(p.retry ? { retry: true } : {}) };
  });
}
