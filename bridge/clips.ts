// Lecture clips made readable (docs/developer/10-courses-and-pipeline.md): speech recognition gives the lecturer's words as
// heard, with false starts, restarts and run-on sentences. The model tidies each clip, but may only
// take words out and change punctuation and capitals; code checks that every word it kept is the
// lecturer's, in the lecturer's order, so a clip still says nothing the lecturer didn't. A rewrite
// that fails the check (or cuts too much) isn't used: the clip falls back to readable() in pages.ts.
// Cached by the clip's words, so a week renders again without the model. Erasable TypeScript only.

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentTask, StepOutcome } from "./pipeline.ts";

/** Bumped when the prompt or the check changes, so clips are tidied again. */
export const CLIPS_VERSION = 1;
/** A tidy clip keeps at least this share of the words (stuttered speech loses many): more cut is a summary. */
const MIN_KEPT = 0.45;
/** Words whose deletion changes what's said: negations, and every number. Each must be kept as often as it was said. */
const MEANING = /^(not|no|never|none|nor|neither|nothing|without|cannot|can't|isn't|aren't|wasn't|weren't|don't|doesn't|didn't|won't|wouldn't|shouldn't|couldn't|mustn't|hasn't|haven't|hadn't|\p{N}+)$/u;
const BATCH = 12;

const words = (s: string) => s.toLowerCase().normalize("NFKC").replace(/[’‘]/g, "'").match(/[\p{L}\p{N}']+/gu) ?? [];

/** Whether `edited` only deletes words from `original` (and changes punctuation and case), keeping most of them and every negation and number. */
export function onlyDeletes(original: string, edited: string): boolean {
  const a = words(original);
  const b = words(edited);
  if (!b.length || b.length < a.length * MIN_KEPT) return false;
  const count = (ws: string[]) => ws.filter((w) => MEANING.test(w)).sort().join(" ");
  if (count(a) !== count(b)) return false;
  let i = 0;
  for (const w of b) {
    while (i < a.length && a[i] !== w) i++;
    if (i === a.length) return false;
    i++;
  }
  return true;
}

export function clipsPrompt(file: string) {
  return [
    `\`${file}\` holds lecture clips: what a lecturer said, as speech recognition heard it. Make each one easy to read.`,
    "You may only:",
    "- delete words: fillers, false starts, restarts, repeated words, asides that go nowhere;",
    "- change punctuation and capital letters: split run-on speech into sentences, add commas.",
    "Never add a word, change a word, or reorder words: every word you keep must be the lecturer's, in the same order. Keep everything with meaning, including the lecturer's examples and emphasis, and keep every \"not\", negation and number exactly as said. If a clip is fine as it is, return it unchanged.",
    'Write out/clips.json: { "clips": [{ "id": "<id>", "text": "<the tidied clip>" }] }, one entry per clip.',
  ].join("\n");
}

interface Cached { version: number; text: string | null }

async function readCached(file: string): Promise<Cached | null> {
  try {
    const v = JSON.parse(await readFile(file, "utf8")) as Cached;
    return v.version === CLIPS_VERSION ? v : null;
  } catch {
    return null;
  }
}

async function writeCached(file: string, v: Cached) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(v));
  await rename(tmp, file);
}

const keyOf = (quote: string) => createHash("sha256").update(quote).digest("hex").slice(0, 32);

/**
 * Tidied text for each clip (by unit id) that the model tidied and the check passed. Clips whose
 * tidy-up failed are cached as such, so they aren't sent again; a model error leaves them for next time.
 */
export async function readableClips(clips: { id: string; quote: string }[], agent: AgentTask, work: string, progress?: (s: string) => void, o: { where?: string; outcome?: StepOutcome; cacheOnly?: boolean; missing?: string[] } = {}): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const todo: { id: string; quote: string; file: string }[] = [];
  for (const c of clips) {
    const file = join(work, "clips", `${keyOf(c.quote)}.json`);
    const hit = await readCached(file);
    if (hit) {
      if (hit.text) out.set(c.id, hit.text);
    } else todo.push({ ...c, file });
  }
  // Past the run's time budget: the cache only (plan 3.1); what's left waits for the next job.
  if (o.cacheOnly && todo.length) {
    o.missing?.push(`${todo.length} lecture clip${todo.length === 1 ? "" : "s"} to tidy`);
    return out;
  }
  for (let k = 0; k < todo.length; k += BATCH) {
    const batch = todo.slice(k, k + BATCH);
    progress?.(`tidying ${batch.length} lecture clip${batch.length === 1 ? "" : "s"}`);
    let raw: unknown;
    const label = `Tidy ${batch.length} lecture clip${batch.length === 1 ? "" : "s"}${o.where ? ` for ${o.where}` : ""}${todo.length > BATCH ? ` (${k / BATCH + 1} of ${Math.ceil(todo.length / BATCH)})` : ""}`;
    try {
      raw = await agent({
        label,
        phase: "clips",
        files: { "clips.json": JSON.stringify({ clips: batch.map((c) => ({ id: c.id, text: c.quote })) }, null, 1) },
        outFile: "clips.json",
        prompt: (dir) => clipsPrompt(join(dir, "clips.json")),
      });
    } catch {
      continue;
    }
    const got = new Map(
      (Array.isArray((raw as { clips?: unknown })?.clips) ? (raw as { clips: { id?: unknown; text?: unknown }[] }).clips : [])
        .filter((c) => typeof c.id === "string" && typeof c.text === "string")
        .map((c) => [c.id as string, (c.text as string).trim()]),
    );
    let kept = 0;
    for (const c of batch) {
      const text = got.get(c.id);
      const ok = !!text && onlyDeletes(c.quote, text);
      if (ok) {
        out.set(c.id, text!);
        kept++;
      }
      await writeCached(c.file, { version: CLIPS_VERSION, text: ok ? text! : null });
    }
    o.outcome?.(label, `**Kept** ${kept} of ${batch.length} tidy-ups: each only deleted fillers and false starts and changed punctuation.${kept < batch.length ? ` **Rejected** ${batch.length - kept}: ${batch.length - kept === 1 ? "it" : "they"} added, changed or reordered a word (or dropped a negation or number), so only obvious fillers are taken out of ${batch.length - kept === 1 ? "that clip" : "those clips"}.` : ""}`);
  }
  return out;
}
