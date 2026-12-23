// A section that comes back without what every section promises gets one more, short call for just
// the missing pieces (docs/developer/10-courses-and-pipeline.md, "A second look"): sentences left out for citing
// nothing, no worked example, nothing to try, a picture talked about but not shown. The model sends
// only the new blocks and where they go, so what was already good stays word for word. Code keeps
// the result only when it closes gaps and loses nothing. Erasable TypeScript only (see lib.ts).

import type { Composed } from "./compose.ts";
import { needsPicture, sendsElsewhere } from "./self-contained.ts";

type Entry = Record<string, unknown>;
const list = (v: unknown) => (Array.isArray(v) ? (v as unknown[]) : []);
const row = (v: unknown) => (v && typeof v === "object" ? v : {}) as Entry;
const quoted = (s: string) => `"${s.replace(/\s+/g, " ").trim().slice(0, 100)}${s.trim().length > 100 ? "…" : ""}"`;

const EXAMPLE = /\b(?:for example|for instance|example|e\.g\.|suppose|consider)\b/i;
/** The student never sees that a long section was written in parts. */
const NAMES_A_PART = /\bthis part\b|\bpart \d+ of \d+\b/i;

const size = (c: Composed) => c.body.reduce((n, b) => n + ("text" in b && b.text ? b.text.length : 0) + ("question" in b && b.question ? b.question.length : 0), 0);

/** The words of an entry as the model wrote them, before anything was left out. */
function words(entry: Entry): string[] {
  const fields = [entry.preview, entry.prequestion, entry.watch, ...list(entry.recall), ...list(entry.body)].map(row);
  return fields.flatMap((f) => [f.text, f.question, f.hint, f.q, f.a].filter((x): x is string => typeof x === "string"));
}

/** Shorter than this, the sources only touch on the topic: there is no method to work through. */
const SUBSTANCE = 400;

/**
 * What a section still lacks, in words for the writer; normally nothing. `whole` is false for one
 * part of a long section and for an update, where the rest of it may already have the example.
 */
export function sectionFaults(entry: unknown, made: Composed, o: { dropped: string[]; whole: boolean; practice: boolean; pictures: boolean }): string[] {
  const out: string[] = [];
  const say = made.body.filter((b) => b.t === "say");
  for (const d of [...new Set(o.dropped)].slice(0, 12)) out.push(`Left out by the citation check: ${d.replace(/^[^:]+: /, "")}. Give the block again with a correct cite, in its place.`);
  const said = words(row(entry));
  for (const s of said.filter(sendsElsewhere).slice(0, 4)) out.push(`${quoted(s)} sends the student somewhere else. Say or show here what they would find there.`);
  for (const s of said.filter((x) => NAMES_A_PART.test(x)).slice(0, 2)) out.push(`${quoted(s)} names a part. The student sees one section: name the idea instead.`);
  if (o.pictures && !made.body.some((b) => b.t === "show")) {
    const about = say.find((b) => needsPicture(b.text));
    if (about) out.push(`${quoted(about.text)} talks about a picture the student can't see. Show it just before, cropped.`);
  }
  if (o.whole && size(made) >= SUBSTANCE) {
    const tried = say.some((b) => b.question);
    if (!tried && !made.body.some((b) => b.t === "example") && !say.some((b) => b.origin || EXAMPLE.test(b.text)))
      out.push("Nothing is worked through. Work one example, step by step.");
    if (!tried && !o.practice) out.push("There is nothing to try. Set one exercise with its full working, as a say block with a question.");
  }
  // Not worth a call of their own, but asked for with the rest.
  if (!out.length) return out;
  if (!made.preview) out.push("There is no usable preview.");
  if (!made.recall.length) out.push("There is no usable recall question.");
  return out;
}

/** The draft with its blocks numbered, and what to put right, as the writer sees it. */
export function draftFor(entry: unknown, faults: string[]) {
  const e = row(entry);
  return { fix: faults, ...e, body: list(e.body).map((b, n) => ({ n, ...row(b) })) };
}

export function secondLookPrompt(file: string, draft: string) {
  return [
    "",
    `This is a second look at sections you already wrote. \`${draft}\` has each one, its blocks numbered with \`n\`, and in \`fix\` what it still lacks. \`${file}\` has the same evidence as before.`,
    "Send only what puts `fix` right, following every rule above. Everything else in the draft stays as it is, so don't send it again.",
    "- `body`: the new blocks. Each has `at`, the `n` of the block it goes before (leave `at` out for the end), and `instead: true` when it takes that block's place.",
    "- `preview`, `prequestion`, `watch`, `recall`: only when `fix` is about them.",
    "If something in `fix` has no place in this topic, or its sources can't support it, leave it. A section with nothing to add has an empty `body`.",
    'Write `out/composed.json`: `{ "C5.1": { "body": [ {"at":3,"t":"say","text":"…","cite":["s1"]} ] }, … }`, one entry per section in the draft.',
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
    const place = Number.isInteger(at) && (at as number) >= 0 && (at as number) < body.length ? (at as number) : body.length;
    if (instead === true && place < body.length) replaced.add(place);
    before.set(place, [...(before.get(place) ?? []), block]);
  }
  const recall = [...list(e.recall), ...list(f.recall)];
  return {
    ...e,
    ...Object.fromEntries((["preview", "prequestion", "watch"] as const).flatMap((k) => (f[k] ? [[k, f[k]]] : []))),
    body: [...body.flatMap((b, i) => [...(before.get(i) ?? []), ...(replaced.has(i) ? [] : [b])]), ...(before.get(body.length) ?? [])],
    recall,
  };
}

/** Whether the second version is worth having: fewer gaps, and nothing the first one taught is gone. */
export const better = (was: { made: Composed; faults: string[] }, now: { made: Composed; faults: string[] }) =>
  now.faults.length < was.faults.length && size(now.made) >= size(was.made) * 0.9 && now.made.body.length >= was.made.body.length - 1;
