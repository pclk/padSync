// Matrices with stacked fractions in them. KaTeX sets their rows as close as plain numbers', so one fraction
// runs into the next: they're set further apart (tex.ts), which makes those pages taller, so their layout has
// a revision of its own (layout-revision.ts). MatrixRows.swift is the same rule.

/** The first fraction in a matrix or array in `text` ("frac", "dfrac" or "tfrac"), or null. */
export function matrixFraction(text: string): "frac" | "dfrac" | "tfrac" | null {
  for (let at = text.indexOf("\\begin{"); at >= 0; at = text.indexOf("\\begin{", at + 1)) {
    const name = at + 7, close = text.indexOf("}", name);
    if (close < 0) return null;
    if (!/^(?:[a-zA-Z]*matrix\*?|array)$/.test(text.slice(name, Math.min(close, name + 24)))) continue;
    const end = text.indexOf("\\end{", close), found = /\\([dt]?frac)/.exec(text.slice(close, end < 0 ? undefined : end));
    if (found) return found[1] as "frac" | "dfrac" | "tfrac";
  }
  return null;
}

/** Whether any of a page's words have one. */
export function hasMatrixFraction(value: unknown): boolean {
  if (typeof value === "string") return matrixFraction(value) !== null;
  if (Array.isArray(value)) return value.some(hasMatrixFraction);
  return !!value && typeof value === "object" && Object.values(value).some(hasMatrixFraction);
}
