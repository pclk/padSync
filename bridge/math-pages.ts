// Pages whose text layer loses their maths (docs/developer/10-courses-and-pipeline.md, "Reading maths"): a PDF's text puts
// 21/41 as "21 41", 10² as "102", runs words together, and turns formulas set in maths fonts into
// noise ("u² + 2v² + 3w² = 10" comes out as "ư= + 2U₴ + 3г= = 10"). Such a page is rendered and the
// model transcribes it to Markdown with LaTeX, twice, independently. A transcription is kept when
// its prose says what the text layer says (the words are reliable there, the maths isn't) and the
// two readings agree on every digit and sign and nearly every word; when they don't, a third decides.
// A page with no agreement is shown as its picture instead. Erasable TypeScript only (see lib.ts).

import type { AgentTask, StepOutcome } from "./pipeline.ts";

/** 2D operators whose bounds or radicands lose their layout in PDF text layers. */
const TWO_D_MATHS = /[∫∑∏√]/u;

/** Whether a page's text layer is likely to have lost maths or spacing. */
export function needsPageImage(text: string) {
  if (!text.trim()) return false;
  // Private Use Area / replacement glyphs: Symbol, MT Extra or Wingdings fonts read as noise.
  if (/[\uE000-\uF8FF\uFFFD]/.test(text)) return true;
  // Letters from other scripts inside a line of maths: a maths font read as text
  // (excludes clean Unicode subscripts/superscripts like ₀–₉ and ⁰–⁹).
  const noise = (text.match(/[Ā-ɏЀ-ӿḀ-ỿ]/g) ?? []).length;
  if (noise >= 2) return true;
  const words = text.split(/\s+/).filter(Boolean);
  const runTogether = words.filter((w) => /^[A-Za-z’']{16,}$/.test(w) && !/^[A-Z][a-z]+$/.test(w)).length;
  if (runTogether >= 2) return true;
  if (/\b\d+ \d+ [a-z]\b/.test(text) || TWO_D_MATHS.test(text)) return true;
  // Corrupted exponent/operator glyphs immediately after a variable (e.g. "𝑥#≥0").
  if (/[a-zA-Z𝑎-𝑧𝐴-𝑍][#₴$@](?=[=<>≤≥+\-)\s])/u.test(text)) return true;
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  // Stacked single-token math lines (vertical fractions, binomials or matrices split across lines).
  let stack = 0;
  for (const l of lines) {
    if (/^[a-zA-Z0-9𝑎-𝑧𝐴-𝑍+\-−()=≤≥<>!,.]{1,8}$/u.test(l) && !/^\d{1,3}$/.test(l)) {
      if (++stack >= 4) return true;
    } else stack = 0;
  }
  // Large mid-line blank gap on a body line where an inline formula image was omitted.
  if (lines.slice(1, -1).some((l) => /[a-z,;:] {10,}[a-z]/i.test(l))) return true;
  // Flattened exponents alongside multiple equations (e.g. "|z2|2 = 102 + 82 = 164", "24i2").
  const equations = (text.match(/[=<>≤≥]/g) ?? []).length;
  if (equations >= 3 && /[a-z)|]\d\s*[=+\-−]|=\s*\d+[a-z]\d/.test(text)) return true;
  return false;
}

const LATEX_SYMBOLS: [RegExp, string][] = [
  [/\\(?:leq|le)\b/g, "≤"], [/\\(?:geq|ge)\b/g, "≥"], [/\\(?:neq|ne)\b/g, "≠"], [/\\times\b/g, "×"], [/\\cdot\b/g, "·"],
  [/\\pm\b/g, "±"], [/\\infty\b/g, "∞"], [/\\to\b|\\rightarrow\b/g, "→"], [/\\in\b/g, "∈"], [/\\subseteq\b/g, "⊆"],
  // Named functions are words on the page ("cos v"): their letters stay.
  [/\\(a?r?c?(?:sin|cos|tan|cot|sec|csc)h?|log|ln|exp|lim|max|min|sup|inf|det|gcd|deg|dim|ker|arg)\b/g, " $1 "],
];

/**
 * A page's content as one string of what can be compared: letters, digits and the signs that change
 * meaning (+ − = < > ≤ ≥), lower case, no spaces, layout, figure notes or LaTeX commands.
 */
export function skeleton(s: string, latex = false) {
  let t = s.normalize("NFKC");
  if (latex) {
    t = t.replace(/\[Figure:[^\]]*\]/gi, " ");
    for (const [re, sym] of LATEX_SYMBOLS) t = t.replace(re, sym);
    // \frac, \mathbb, \text, \left … : the command name goes, its arguments stay.
    t = t.replace(/\\[a-zA-Z]+/g, "").replace(/[#*_`>|]/g, " ");
  }
  return t.toLowerCase().replace(/[−–—‐]/g, "-").replace(/[^a-z0-9+\-=<>≤≥]/g, "");
}


const lineKey = (l: string) => l.normalize("NFKC").toLowerCase().replace(/[^a-z]/g, "");

/**
 * Lines that repeat on many pages of a file: running headers and footers, and a slide deck's
 * navigation bar ("Relations on Sets Reflexivity, Symmetry and Transitivity …"). A transcription
 * rightly leaves them out, so the text-layer check does too.
 */
export function repeatedLines(pages: string[]): Set<string> {
  const seen = new Map<string, number>();
  for (const p of pages) for (const k of new Set(p.split("\n").map(lineKey).filter((k) => k.length >= 6))) seen.set(k, (seen.get(k) ?? 0) + 1);
  const min = Math.max(3, Math.ceil(pages.length * 0.3));
  return new Set([...seen].filter(([, n]) => n >= min).map(([k]) => k));
}

/**
 * Whether a transcription says what the text layer says: at least 90% of the layer's words (three
 * letters or more, where a text layer is reliable) appear in it, in any order (a slide's text layer
 * often runs its boxes in another order than they read), and it isn't wildly longer than the page.
 * The running header and footer, and lines repeated across the file (`repeated`), are left out.
 * Two readings must also agree (agree, below), which is what holds the words and maths exact.
 */
export function matchesTextLayer(text: string, transcription: string, repeated: Set<string> = new Set()) {
  const lines = text.trim().split("\n").filter((l) => !repeated.has(lineKey(l)));
  if (lines.length > 4) {
    if (lines[0].length <= 80) lines.shift();
    if (lines[lines.length - 1].length <= 80) lines.pop();
  }
  const words = lines.join(" ").normalize("NFKC").toLowerCase().match(/[a-z]{3,}/g) ?? [];
  // Words run together in the layer ("Thequotient") are matched against the transcription unspaced;
  // a formula's letters in the layer ("xyz") can match the same letters inside the LaTeX.
  const content = skeleton(transcription, true).replace(/[^a-z]/g, "");
  const size = skeleton(transcription, true).length;
  const layerSize = skeleton(lines.join("\n")).length;
  let matched = 0;
  let total = 0;
  for (const w of words) {
    total += w.length;
    if (content.includes(w)) matched += w.length;
  }
  // A page that is nearly all maths has too few words to hold it to: only its length is checked. The
  // length bound is loose: handwritten working on a printed page (a lecturer's annotated solutions)
  // is in the picture but not the text layer. Two readings agreeing is what rules out invented text.
  if (total < 20) return size > 0 && size <= layerSize * 8 + 1500;
  return matched >= total * 0.9 && size <= layerSize * 8 + 1500;
}

/** How alike two readings' words are, 0–1 (longest common subsequence of their letters). */
export function likeness(a: string, b: string) {
  const x = skeleton(a, true).replace(/[^a-z]/g, "");
  const y = skeleton(b, true).replace(/[^a-z]/g, "");
  if (!x.length && !y.length) return 1;
  if (!x.length || !y.length) return 0;
  let prev = new Uint16Array(y.length + 1);
  let cur = new Uint16Array(y.length + 1);
  for (let i = 1; i <= x.length; i++) {
    for (let j = 1; j <= y.length; j++) cur[j] = x[i - 1] === y[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    [prev, cur] = [cur, prev];
  }
  return (2 * prev[y.length]) / (x.length + y.length);
}

/** A reading's digits and signs, in order: two readings of the same maths must have exactly these. */
export const mathsOf = (s: string) => skeleton(s, true).replace(/[a-z]/g, "");

/**
 * Whether two independent readings of a page agree: every digit and sign the same and in the same
 * order (one wrong exponent changes the maths), and their words all but the same.
 */
export const agree = (a: string, b: string) => mathsOf(a) === mathsOf(b) && likeness(a, b) >= 0.97;

const PROMPT = (names: string[]) =>
  [
    `The attached images are pages of a course PDF: ${names.map((n) => `\`${n}\``).join(", ")}, in that order (the number in each name is its page).`,
    "Transcribe each page exactly, as Markdown:",
    "- every word on the page, in reading order, as written: no summary, no corrections, no added explanation;",
    "- maths in LaTeX: inline \\( … \\), display \\[ … \\]; every sign, exponent, subscript, bound and fraction as shown;",
    "- headings as `#`, lists as `-` or `1.`, bold as `**`, tables as Markdown tables;",
    "- a diagram or picture as one line `[Figure: what it shows]`; page headers, footers and page numbers left out.",
    "",
    'Write `out/pages.json`: `{ "page-12.jpg": "…markdown…", … }`, one entry per page; leave out a page you can\'t read.',
  ].join("\n");

/**
 * Transcribes a batch of rendered pages (name → JPEG, "page-<n>.jpg") and returns the ones whose
 * readings agree and match their text layer (`pages`, 1-based by the number in the name).
 */
export async function transcribeBatch(agent: AgentTask, images: Record<string, Uint8Array>, pages: string[], o: { where?: string; outcome?: StepOutcome } = {}): Promise<Record<string, string>> {
  const layer = (name: string) => pages[Number(name.match(/\d+/)?.[0]) - 1] ?? "";
  const repeated = repeatedLines(pages);
  const pageList = (names: string[]) => `page${names.length === 1 ? "" : "s"} ${names.map((n) => n.match(/\d+/)?.[0]).join(", ")}`;
  const read = async (names: string[], what: string) => {
    const label = `${what}${o.where ? `: ${o.where},` : ":"} ${pageList(names)}`;
    const raw = (await agent({ files: Object.fromEntries(names.map((n) => [n, images[n]])), images: names, label, phase: "maths", outFile: "pages.json", prompt: () => PROMPT(names) })) as Record<string, unknown> | null;
    const out: Record<string, string> = {};
    const off: string[] = [];
    for (const n of names) {
      const t = raw?.[n];
      if (typeof t === "string" && t.trim() && t.length <= 40_000 && matchesTextLayer(layer(n), t, repeated)) out[n] = t.trim();
      else off.push(n);
    }
    return { out, label, off };
  };
  const names = Object.keys(images);
  const r1 = await read(names, "Read the maths");
  const first = r1.out;
  const candidates = names.filter((n) => first[n]);
  o.outcome?.(r1.label, candidates.length === names.length ? "**Kept** every page: each reading's words match the PDF's text layer." : `**Kept** ${candidates.length} of ${names.length}. **Dropped** ${pageList(r1.off)}: missing, or the words don't match the PDF's text layer.`);
  if (!candidates.length) return {};
  const r2 = await read(candidates, "Read the maths again, to compare");
  const second = r2.out;
  const ok: Record<string, string> = {};
  const disputed: string[] = [];
  for (const n of candidates) {
    if (second[n] && agree(first[n], second[n])) ok[n] = first[n];
    else disputed.push(n);
  }
  o.outcome?.(r2.label, disputed.length ? `**Agree** on ${pageList(candidates.filter((n) => !disputed.includes(n)))}. **Disagree** on ${pageList(disputed)} (a digit, sign or their order differs): a third reading decides.` : "**Agree** on every page, digit for digit and sign for sign.");
  if (disputed.length) {
    const r3 = await read(disputed, "Read the disputed maths a third time");
    const settled: string[] = [];
    for (const n of disputed) {
      const third = r3.out[n];
      if (!third) continue;
      if (agree(third, first[n])) ok[n] = first[n];
      else if (second[n] && agree(third, second[n])) ok[n] = second[n];
      if (ok[n]) settled.push(n);
    }
    const lost = disputed.filter((n) => !settled.includes(n));
    o.outcome?.(r3.label, `${settled.length ? `**Settled** ${pageList(settled)}: two of three readings agree.` : ""}${lost.length ? `${settled.length ? " " : ""}**No agreement** on ${pageList(lost)}: ${lost.length === 1 ? "it is" : "they are"} shown as a picture of the page.` : ""}`);
  }
  return ok;
}
