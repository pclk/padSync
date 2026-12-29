// Pages whose text layer loses their maths (docs/developer/10-courses-and-pipeline.md, "Reading maths"): a PDF's text puts
// 21/41 as "21 41", 10² as "102", runs words together, and turns formulas set in maths fonts into
// noise ("u² + 2v² + 3w² = 10" comes out as "ư= + 2U₴ + 3г= = 10"). Such a page is rendered and the
// model transcribes it to Markdown with LaTeX. An exact, layout-safe text match needs no second call.
// Otherwise a transcription is kept when
// its prose says what the text layer says (the words are reliable there, the maths isn't) and the
// two readings agree on every digit and sign and nearly every word; when they don't, a third decides.
// A page with no agreement is shown as its picture instead. Erasable TypeScript only (see lib.ts).

import type { AgentTask, StepOutcome } from "./pipeline.ts";

/** 2D operators whose bounds or radicands lose their layout in PDF text layers. */
const TWO_D_MATHS = /[∫∑∏√]/u;

/** Whether a page's text layer is likely to have lost maths or spacing. */
export function needsPageImage(text: string) {
  if (!text.trim()) return false;
  if (/\b(?:dy|dx)\b/i.test(text) && /\bwhat is\b/i.test(text) && /[=*‡]/.test(text)) return true;
  // Printed lead-ins followed by handwritten working, stacked derivatives and
  // flattened superscripts on an exercise sheet are invisible to ordinary OCR.
  if (/\b(?:solution|answer)\b[.:\s]*(?:(?:by|using)\b[^\n]{0,100}[,:])?\s*$/i.test(text) ||
      /\b(?:differentiate|derivative|evaluate|find|lim)\b/i.test(text) &&
      /(?:\b[a-z]\s?\d\b|\bd[xy]\s+d[xt]\b|[′→∞]|[a-z]\s*[=^*]\s*[a-z])/i.test(text)) return true;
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

/** Whether Balanced and Learning-first give the writer this page of a PDF as a picture: it is a scan, has a drawing, or its text can't carry it. */
export const readAsPicture = (text: string, scanned?: boolean, drawn?: boolean) => !!scanned || !!drawn || !text.trim() || needsPageImage(text);

/** LaTeX commands by name. A name ends at anything but a letter, as in \lim_{x} and \log_2 n (to \b, `_` and digits go on with it). */
const command = (names: string) => new RegExp(String.raw`\\(?:${names})(?![a-zA-Z])`, "g");

const LATEX_SYMBOLS: [RegExp, string][] = [
  [command("leq|le"), "≤"], [command("geq|ge"), "≥"], [command("neq|ne"), "≠"], [command("times"), "×"], [command("cdot"), "·"],
  [command("pm"), "±"], [command("infty"), "∞"], [command("to|rightarrow"), "→"], [command("in"), "∈"], [command("subseteq"), "⊆"],
  // Named functions are words on the page ("cos v"): their letters stay.
  [command("(a?r?c?(?:sin|cos|tan|cot|sec|csc)h?|log|ln|exp|lim|max|min|sup|inf|det|gcd|deg|dim|ker|arg)"), " $1 "],
];

/** The same command under its other names. */
const SAME: [RegExp, string][] = [
  [command("[dt]frac"), "\\frac"], [command("bar|overline"), "\\bar"], [command("neg|lnot"), "¬"], [command("wedge|land"), "∧"], [command("vee|lor"), "∨"],
];
const LAYOUT = command("left|right|quad|qquad|displaystyle");
const STRUCTURE = new RegExp(`${command("frac|sqrt|bar|cup|cap|sum|prod|int|notin|subset|supset|supseteq|forall|exists|div").source}|[\\d^_∑∏∫√∪∩±≠×÷∈∉⊂⊆⊃⊇∧∨¬∀∃⁰-₟¹²³]`, "gu");
const symbols = (s: string) => [...SAME, ...LATEX_SYMBOLS].reduce((t, [re, symbol]) => t.replace(re, symbol), s);

/** What a picture shows, in the reader's own words (mathsPrompt): two good readings of a page needn't share them. On one line it can hold an interval, [a, b]. */
const FIGURE = /\[Figure:(?:[^[\]]*|(?:[^[\]\n]|\[[^[\]\n]*\])*)\]/gi;
export const figureNotes = (page: string) => (page.match(FIGURE) ?? []).map((m) => m.slice("[Figure:".length, -1).replace(/\s+/g, " ").trim()).filter(Boolean);

/**
 * A page's content as one string of what can be compared: letters, digits and the signs that change
 * meaning (+ − = < > ≤ ≥), lower case, no spaces, layout, figure notes or LaTeX commands.
 */
export function skeleton(s: string, latex = false) {
  let t = s.normalize("NFKC");
  if (latex) {
    t = t.replace(FIGURE, " ");
    for (const [re, sym] of LATEX_SYMBOLS) t = t.replace(re, sym);
    // \frac, \mathbb, \text, \left … : the command name goes, its arguments stay.
    t = t.replace(/\\[a-zA-Z]+/g, "").replace(/[#*_`|]/g, " ");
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
 * Ambiguous pages also need agreement between two independent readings.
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

/** Accept a single model reading only when the independent PDF text confirms
 * the entire ordered content, including case and punctuation. A lossy word
 * skeleton cannot distinguish exponents, fractions, missing operators or signs.
 * Scans, corrupt glyphs, stacked formulae and short labels always get a second read. */
export function confirmedByLayer(layer: string, reading: string) {
  if (layer.length < 100 || (layer.match(/[A-Za-z]{3,}/g) ?? []).length < 12) return false;
  if (/[\uE000-\uF8FF\uFFFDĀ-ɏЀ-ӿḀ-ỿ∫∑∏√^_⁰-₟¹²³]/u.test(layer) ||
      /[a-zA-Z)]\d|\d\s+\d|[a-z,;:] {10,}[a-z]|[#$@₴]/i.test(layer)) return false;
  if (layer.split("\n").some(l => /^[a-zA-Z0-9+\-−()=≤≥<>!,.]{1,8}$/.test(l.trim()))) return false;
  // Only discard presentation marks and whitespace. Preserve braces, digits,
  // all operators and LaTeX commands that could change mathematical meaning.
  let plain = reading.replace(/^#{1,6} +/gm, "").replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/\\[()[\]]/g, "");
  for (const [re, sym] of LATEX_SYMBOLS) plain = plain.replace(re, sym);
  const compact = (s: string) => s.normalize("NFC").replace(/\s+/g, "");
  return compact(layer) === compact(plain);
}

/** How alike two readings' words are, 0–1 (longest common subsequence of their letters). */
export function likeness(a: string, b: string) {
  const x = skeleton(a, true).replace(/[^a-z]/g, "");
  const y = skeleton(b, true).replace(/[^a-z]/g, "");
  if (x === y) return 1;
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

// Keep positions of bounds, powers and fractions among the digits. A flat
// digit comparison alone would accept x² as x₂ and 1 over 2 as 12.
const mathStructure = (s: string) => symbols(s).match(STRUCTURE)?.join("") ?? "";

// Prose can tolerate a spelling difference. A single changed variable, function or
// operator matters even on a page with hundreds of otherwise identical words.
// TeX permits omitting braces around exactly one script atom. Leave compound
// scripts grouped: x^12 and x^{12} are different expressions.
function scripts(value: string) {
  return value.replace(/([_^])\{\s*([a-zA-Z0-9])\s*\}/g, "$1$2");
}

export function formulaTokens(input: string) {
  const value = symbols(scripts(input).normalize("NFC").replace(LAYOUT, "").replace(/\\[,;! ]/g, ""))
    .replace(/−/g, "-").replace(/[’′]/g, "'").replace(/\*\*/g, "");
  const parts = value.split(/(\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|\$[^$]+\$)/g);
  return parts.map((part,i) => i % 2
    ? part.replace(/\\[()[\]]|\$|\s/g, "")
    : (part.match(/\\[a-zA-Z]+|\b(?:[a-zA-Z]|[a-zA-Z]*\d+[a-zA-Z]*|(?:arc)?(?:sin|cos|tan|sec|csc|cot)h?|lim|log|ln|exp|det|[dD][a-zA-Z])\b|[α-ωΑ-Ω𝑎-𝑧]|[\d.+\-*/=<>^_′'!≤≥±×÷∈∉∫∑√%]/gu) ?? []).join(" ")).join("|");
}

/** Compare every digit, sign and structural operator, then the prose. */
export function agree(first: string, second: string) {
  const [a, b] = [first, second].map((s) => s.replace(FIGURE, " "));
  return mathsOf(a) === mathsOf(b) && formulaTokens(a) === formulaTokens(b) && mathStructure(a) === mathStructure(b) && likeness(scripts(a), scripts(b)) >= 0.97;
}

export const mathsPrompt = (names: string[]) =>
  [
    `The attached images are pages of course material: ${names.map((n) => `\`${n}\``).join(", ")}, in that order (the number in each name is its page).`,
    "Transcribe each page exactly, as Markdown:",
    "- Use consistent LaTeX: \\frac{a}{b}, \\sin and \\tan, ^{2}, \\ln, \\cdot. Use the question labels exactly as printed. Include legible handwritten working after Solution. Omit unreadable pages.",
    "- every word on the page, in reading order, as written: no summary, no corrections, no added explanation;",
    "- maths in LaTeX: inline \\( … \\), display \\[ … \\]; every sign, exponent, subscript, bound and fraction as shown;",
    "- headings as `#`, lists as `-` or `1.`, bold as `**`, tables as Markdown tables;",
    "- a diagram or picture as one line `[Figure: what it shows]`; page headers, footers and page numbers left out.",
    "",
    'Write `out/pages.json`: `{ "page-12.jpg": "…markdown…", … }`, one entry per page; leave out a page you can\'t read.',
  ].join("\n");

/**
 * Transcribes rendered pages and returns only those verified by a precise text-layer
 * match or independent model agreement and a matching text layer (`pages`, 1-based by the number in the name).
 */
export async function transcribeBatch(agent: AgentTask, images: Record<string, Uint8Array>, pages: string[], o: { where?: string; outcome?: StepOutcome; scanned?: ReadonlySet<number>; escalate?: boolean; noConsensus?: (name: string) => void } = {}): Promise<Record<string, string>> {
  const layer = (name: string) => pages[Number(name.match(/\d+/)?.[0]) - 1] ?? "";
  const repeated = repeatedLines(pages);
  const pageList = (names: string[]) => `page${names.length === 1 ? "" : "s"} ${names.map((n) => n.match(/\d+/)?.[0]).join(", ")}`;
  const read = async (names: string[], what: string, escalate = false) => {
    const label = `${what}${o.where ? `: ${o.where},` : ":"} ${pageList(names)}`;
    const raw = (await agent({ files: Object.fromEntries(names.map((n) => [n, images[n]])), images: names, label, phase: "maths", escalate, outFile: "pages.json", prompt: () => mathsPrompt(names) })) as Record<string, unknown> | null;
    const out: Record<string, string> = {};
    const off: string[] = [];
    for (const n of names) {
      const t = raw?.[n];
      // OCR commonly confuses ln(x) with In(x). Only relax this text-layer
      // spelling check on a scan. The two image readings must still agree.
      const scan = o.scanned?.has(Number(n.match(/\d+/)?.[0]));
      if (typeof t === "string" && t.trim() && t.length <= 40_000 && (matchesTextLayer(layer(n), t, repeated) ||
          (scan && matchesTextLayer(layer(n).replace(/\bIn(?=[a-z(])/g, "ln"), t, repeated)))) out[n] = t.trim();
      else off.push(n);
    }
    return { out, label, off };
  };
  const names = Object.keys(images);
  const r1 = await read(names, "Read the maths");
  const first = r1.out;
  const ok: Record<string, string> = {};
  const candidates = names.filter(n => {
    if (!first[n]) return false;
    const page = Number(n.match(/\d+/)?.[0]);
    if (o.scanned?.has(page) || !confirmedByLayer(layer(n), first[n])) return true;
    ok[n] = first[n];
    return false;
  });
  o.outcome?.(r1.label, [
    Object.keys(ok).length ? "**Verified against the PDF text** " + pageList(Object.keys(ok)) + "." : "",
    candidates.length ? "**Checking independently** " + pageList(candidates) + "." : "",
    r1.off.length ? "**Dropped** " + pageList(r1.off) + " (missing or inconsistent text)." : "",
  ].filter(Boolean).join(" "));
  if (!candidates.length) return ok;
  const r2 = await read(candidates, "Read the maths again, to compare");
  const second = r2.out;
  const disputed: string[] = [];
  for (const n of candidates) {
    if (second[n] && agree(first[n], second[n])) ok[n] = first[n];
    else disputed.push(n);
  }
  o.outcome?.(r2.label, disputed.length ? `**Agree** on ${pageList(candidates.filter((n) => !disputed.includes(n)))}. **Disagree** on ${pageList(disputed)} (a digit, sign or their order differs): a third reading decides.` : "**Agree** on every page, digit for digit and sign for sign.");
  if (disputed.length) {
    const r3 = await read(disputed, "Read the disputed maths a third time", o.escalate);
    const settled: string[] = [];
    for (const n of disputed) {
      const third = r3.out[n];
      if (!third) continue;
      if (agree(third, first[n])) ok[n] = first[n];
      else if (second[n] && agree(third, second[n])) ok[n] = second[n];
      if (ok[n]) settled.push(n);
    }
    const lost = disputed.filter((n) => !settled.includes(n));
    // A completed three-way disagreement can be reused on automatic
    // retries. Missing or malformed output always remains retryable.
    for (const n of lost) if (second[n] && r3.out[n]) o.noConsensus?.(n);
    o.outcome?.(r3.label, `${settled.length ? `**Settled** ${pageList(settled)}: two of three readings agree.` : ""}${lost.length ? `${settled.length ? " " : ""}**No agreement** on ${pageList(lost)}: ${lost.length === 1 ? "it is" : "they are"} shown as a picture of the page.` : ""}`);
  }
  return ok;
}
