import katex from "katex";

/** The colours an answer may use; each is a class (md-c-*, md-hl-*) with light and dark values. */
export const MD_COLORS = ["red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "gray"] as const;

// `\red{x}` and friends colour maths with the same classes as text, so a term keeps its colour
// in prose and in equations. Only that class may be set: KaTeX trusts nothing else.
const COLOR_MACROS = Object.fromEntries(MD_COLORS.map((c) => [`\\${c}`, `\\htmlClass{md-c-${c}}{#1}`]));
const trustColour = (ctx: { command: string; class?: string }) => ctx.command === "\\htmlClass" && /^md-c-[a-z]+$/.test(ctx.class ?? "");

const TEX_CACHE_MAX = 1000;
const texCache = new Map<string, string>();

/** LaTeX to KaTeX HTML, with the same colour macros as Markdown (also used by padSync HTML pages). */
export function tex(src: string, displayMode: boolean): string {
  const key = (displayMode ? "D\u0000" : "I\u0000") + src;
  let out = texCache.get(key);
  if (out !== undefined) {
    texCache.delete(key);
    texCache.set(key, out);
    return out;
  }
  out = katex.renderToString(src, { displayMode, throwOnError: false, strict: "ignore", trust: trustColour, macros: { ...COLOR_MACROS } });
  texCache.set(key, out);
  if (texCache.size > TEX_CACHE_MAX) texCache.delete(texCache.keys().next().value!);
  return out;
}
