import katex from "katex";
import { matrixFraction } from "./matrix-rows";

/** The colours an answer may use; each is a class (md-c-*, md-hl-*) with light and dark values. */
export const MD_COLORS = ["red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "gray"] as const;

// `\red{x}` and friends colour maths with the same classes as text, so a term keeps its colour
// in prose and in equations. Only that class may be set: KaTeX trusts nothing else.
const COLOR_MACROS = Object.fromEntries(MD_COLORS.map((c) => [`\\${c}`, `\\htmlClass{md-c-${c}}{#1}`]));
const trustColour = (ctx: { command: string; class?: string }) => ctx.command === "\\htmlClass" && /^md-c-[a-z]+$/.test(ctx.class ?? "");

// Additional notation common in linear algebra replies. Never redefine operators on printed pages.
const operators = ["rank", "nullity", "null", "Null", "col", "Col", "row", "Row", "diag", "tr", "trace", "span", "Span", "im", "proj", "rref", "RREF"];
const CHAT_MACROS = {
  ...Object.fromEntries(operators.map(op => ["\\" + op, "\\operatorname{" + op + "}"])),
  ...Object.fromEntries(["R", "C", "Q", "N", "Z"].flatMap(c => ["\\" + c, "\\" + c + c].map(key => [key, "\\mathbb{" + c + "}"]))),
  "\\norm": "\\left\\lVert #1 \\right\\rVert",
  "\\abs": "\\left\\lvert #1 \\right\\rvert",
  "\\inner": "\\left\\langle #1,#2 \\right\\rangle",
};

/** Rows of a matrix with stacked fractions in it: KaTeX sets them as close as plain numbers, one on another. */
function matrixRows(src: string): Record<string, string> {
  const frac = matrixFraction(src);
  return frac ? { "\\arraystretch": frac === "dfrac" ? "2" : "1.45" } : {};
}

const TEX_CACHE_MAX = 1000;
const texCache = new Map<string, string>();

/** LaTeX to KaTeX HTML, with the same colour macros as Markdown (also used by padSync HTML pages). */
export function tex(src: string, displayMode: boolean, mode?: "chat"): string {
  const key = (mode ?? "") + (displayMode ? "D\u0000" : "I\u0000") + src;
  let out = texCache.get(key);
  if (out !== undefined) {
    texCache.delete(key);
    texCache.set(key, out);
    return out;
  }
  // KaTeX does not accept LaTeX intercolumn material. Drop spacing alone
  // in array preambles, never mathematical labels or content in the cells.
  const formula = src.replace(/(\\begin\{array\}\s*\{)((?:[lcr|\s]|@\{\s*\\(?:q?quad|[,;:!])\s*\})+)\}/g,
    (_, start, spec: string) => start + spec.replace(/@\{[^}]*\}/g, "") + "}");
  out = katex.renderToString(formula, { displayMode, throwOnError: false, strict: "ignore", trust: trustColour, macros: { ...matrixRows(src), ...(mode === "chat" ? CHAT_MACROS : {}), ...COLOR_MACROS } });
  texCache.set(key, out);
  if (texCache.size > TEX_CACHE_MAX) texCache.delete(texCache.keys().next().value!);
  return out;
}
