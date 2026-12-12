// Dialogue mode's reply as speech: Markdown and LaTeX made into words, a sentence at a time as it
// streams. Shared by the device that speaks it (src/lib/dialogue.ts, chat/useDialogue.ts) and the
// Mac bridge, which makes each sentence's voice as soon as the model writes it (bridge/speech.ts):
// both must cut the reply into the same pieces, or the Mac's early voice is never used. No imports,
// erasable TypeScript only (see lib.ts).

const TEX_WORDS: [RegExp, string][] = [
  [/\\(?:in)\b/g, " in "],
  [/\\notin\b/g, " not in "],
  [/\\subseteq\b/g, " is a subset of "],
  [/\\subset\b/g, " is a proper subset of "],
  [/\\cup\b/g, " union "],
  [/\\cap\b/g, " intersect "],
  [/\\forall\b/g, " for all "],
  [/\\exists\b/g, " there exists "],
  [/\\(?:Rightarrow|implies)\b/g, " implies "],
  [/\\(?:Leftrightarrow|iff)\b/g, " if and only if "],
  [/\\(?:land|wedge)\b/g, " and "],
  [/\\(?:lor|vee)\b/g, " or "],
  [/\\neg\b/g, " not "],
  [/\\(?:le|leq)\b/g, " less than or equal to "],
  [/\\(?:ge|geq)\b/g, " greater than or equal to "],
  [/\\neq?\b/g, " not equal to "],
  [/\\times\b/g, " times "],
  [/\\cdot\b/g, " times "],
  [/\\mid\b/g, " divides "],
  [/\\emptyset\b|\\varnothing\b/g, " the empty set "],
  [/\\mathbb\{N\}/g, " the naturals "],
  [/\\mathbb\{Z\}/g, " the integers "],
  [/\\mathbb\{R\}/g, " the reals "],
  [/\\mathbb\{Q\}/g, " the rationals "],
  [/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, " $1 over $2 "],
  [/\^2\b/g, " squared "],
  [/\^\{?([^{}\s])\}?/g, " to the $1 "],
  [/_\{?([^{}\s]+)\}?/g, " $1 "],
  [/</g, " less than "],
  [/>/g, " greater than "],
  [/=/g, " equals "],
];

function texToWords(tex: string) {
  let s = tex;
  for (const [re, w] of TEX_WORDS) s = s.replace(re, w);
  return s.replace(/\\[a-zA-Z]+/g, " ").replace(/[{}\\]/g, " ");
}

/** A reply in Markdown as plain text to read aloud. */
export function speakable(md: string): string {
  let s = md;
  if (s.includes("```")) {
    // Where the models differed (src/lib/differences.ts) is shown in the chat, not said.
    s = s.replace(/```padsync-(?:differences|citations|evidence-check|source-comparison|moves|figure)[\s\S]*?(```|$)/g, " ");
    s = s.replace(/```[\s\S]*?(```|$)/g, " (code is in the chat) ");
  }
  // Citations (src/lib/citations.ts) are chips in the chat; read aloud, the sentence is enough.
  if (s.includes("[cite:")) s = s.replace(/\s*\[cite:[A-Za-z0-9_-]{1,32}\]/g, "");
  if (s.includes("$") || s.includes("\\")) {
    s = s.replace(/\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/g, (_m, a, b) => texToWords(a ?? b));
    s = s.replace(/\$((?:\\\$|[^$\n])+?)\$|\\\(([\s\S]+?)\\\)/g, (_m, a, b) => texToWords(a ?? b));
  }
  if (s.includes(":::")) s = s.replace(/^:::\s*\w*\s*/gm, "");
  if (s.includes("[")) {
    s = s.replace(/\[([^\]]*)\]\{\.[\w-]+\}/g, "$1");
    s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, "");
    s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  }
  if (s.includes("`")) s = s.replace(/`([^`]*)`/g, "$1");
  s = s.replace(/^\s{0,3}(#{1,6}|[-*+]|\d+[.)]|>)\s+/gm, "");
  if (s.includes("*") || s.includes("_") || s.includes("~")) s = s.replace(/[*_~]{1,3}([^*_~\n]+)[*_~]{1,3}/g, "$1");
  if (s.includes("|")) s = s.replace(/\|/g, ", ");
  return s
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();
}

/** The first piece may end at a clause (", ", "; ", ": ", " — ") once it is this long, so the voice starts sooner. */
export const FIRST_CLAUSE_MIN = 24;

/**
 * The sentences of a streaming reply that are ready to say: those after `from` (characters of
 * the speakable text already handed out) that end in . ! ? or a line break, or all of the rest
 * once the reply is `done`. Returns them and the new offset.
 *
 * The first piece (from 0) ends at a clause instead when one comes first, at least
 * FIRST_CLAUSE_MIN characters in. It depends only on the text up to it, however much of the
 * reply has arrived, so the device and the Mac cut it the same.
 */
const SENTENCE_RE = /[^.!?\n]*(?:[.!?]+(?=\s|$)|\n)/g;
const FIRST_SENTENCE_RE = /[^.!?\n]*(?:[.!?]+(?=\s|$)|\n)/;
const CLAUSE_RE = /[,;:](?=\s)|\s[\u2014\u2013](?=\s)/g;

export function nextSentences(text: string, from: number, done: boolean): { sentences: string[]; offset: number } {
  const rest = from === 0 ? text : text.slice(from);
  const sentences: string[] = [];
  SENTENCE_RE.lastIndex = 0;
  let used = 0;
  if (from === 0 && rest.length > FIRST_CLAUSE_MIN) {
    CLAUSE_RE.lastIndex = FIRST_CLAUSE_MIN;
    const c = CLAUSE_RE.exec(rest);
    if (c) {
      const sentence = FIRST_SENTENCE_RE.exec(rest);
      const sentenceEnd = sentence ? sentence.index + sentence[0].length : Infinity;
      if (c.index + c[0].length <= sentenceEnd) {
        const s = rest.slice(0, c.index + c[0].length).trim();
        if (s) sentences.push(s);
        used = c.index + c[0].length;
        SENTENCE_RE.lastIndex = used;
      }
    }
  }
  for (let m = SENTENCE_RE.exec(rest); m; m = SENTENCE_RE.exec(rest)) {
    if (!m[0]) {
      SENTENCE_RE.lastIndex++;
      continue;
    }
    // A sentence end at the very end of streamed text might be "3." of "3.5": wait for more.
    if (!done && m.index + m[0].length === rest.length && !m[0].endsWith("\n")) break;
    const s = m[0].trim();
    if (s) sentences.push(s);
    used = m.index + m[0].length;
  }
  if (done && used < rest.length) {
    const s = rest.slice(used).trim();
    if (s) sentences.push(s);
    used = rest.length;
  }
  return { sentences, offset: from + used };
}

/**
 * The student pointing at their own handwriting ("look at what I wrote", "check my working", "on
 * the pad"): a spoken dialogue turn then wants the latest picture of the page even if the ink
 * hasn't changed (src/components/chat/useDialogue.ts InkGate; bridge/live-voice.ts).
 */
export const HANDWRITING_RE = /\b(?:(?:look|check|see)\w*\s+(?:at\s+)?(?:what|how)\s+I(?:'ve|\s+have)?\s+(?:wr[io]te|written|drew|drawn|did|done|put)|(?:check|look\s+at|see|read)\s+(?:over\s+)?my\s+(?:working|work|writing|handwriting|notes|steps?|proof|answer|diagram|drawing|ink)|(?:on|in)\s+(?:the|my)\s+(?:pad|ipad|page|screen)|what\s+I(?:'ve|\s+have)?\s+(?:just\s+)?(?:wr[io]te|written|drawn|drew)|my\s+handwriting)\b/i;

export const mentionsHandwriting = (text: string) => HANDWRITING_RE.test(text);

/** A Markdown rule is also readable in older clients. Never send even a partial
 * separator to speech. A missing rule leaves the whole answer available as narration. */
export function dialoguePartsOf(output: string, visual?: boolean) {
  const rule = visual && /\n[ \t]*---[ \t]*(?:\r?\n|$)/.exec(output);
  if (!rule) return { spoken: visual ? output.replace(/\n[ \t]*-{1,2}$/, "") : output, reference: null };
  return { spoken: output.slice(0, rule.index).trimEnd(), reference: output.slice(rule.index + rule[0].length).trimStart() };
}
