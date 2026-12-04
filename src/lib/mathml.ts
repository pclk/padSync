// MathML (from EPUB 3 books) to LaTeX for KaTeX. Pure TypeScript on a small tree built from the
// EPUB tokenizer's tokens, so Node tests run the same code. A TeX annotation, when the publisher
// included one, wins; otherwise Presentation MathML is converted. Anything else (Content MathML,
// wrong arity) is reported as unsupported, and the caller falls back to readable text.

export interface MathNode {
  name: string;
  attrs: Record<string, string>;
  children: (MathNode | string)[];
}

class Unsupported extends Error {}

const GREEK: Record<string, string> = {
  α: "\\alpha", β: "\\beta", γ: "\\gamma", δ: "\\delta", ε: "\\epsilon", ϵ: "\\epsilon", ζ: "\\zeta", η: "\\eta", θ: "\\theta", ϑ: "\\vartheta", ι: "\\iota",
  κ: "\\kappa", λ: "\\lambda", μ: "\\mu", ν: "\\nu", ξ: "\\xi", π: "\\pi", ϖ: "\\varpi", ρ: "\\rho", ϱ: "\\varrho", σ: "\\sigma", ς: "\\varsigma",
  τ: "\\tau", υ: "\\upsilon", φ: "\\phi", ϕ: "\\phi", χ: "\\chi", ψ: "\\psi", ω: "\\omega", Γ: "\\Gamma", Δ: "\\Delta", Θ: "\\Theta", Λ: "\\Lambda",
  Ξ: "\\Xi", Π: "\\Pi", Σ: "\\Sigma", Υ: "\\Upsilon", Φ: "\\Phi", Ψ: "\\Psi", Ω: "\\Omega",
};

const SYMBOLS: Record<string, string> = {
  ...GREEK,
  "∑": "\\sum", "∏": "\\prod", "∐": "\\coprod", "∫": "\\int", "∬": "\\iint", "∭": "\\iiint", "∮": "\\oint", "⋃": "\\bigcup", "⋂": "\\bigcap",
  "≤": "\\le", "≥": "\\ge", "≠": "\\ne", "≈": "\\approx", "≡": "\\equiv", "∼": "\\sim", "≃": "\\simeq", "≅": "\\cong", "∝": "\\propto", "≪": "\\ll", "≫": "\\gg",
  "×": "\\times", "÷": "\\div", "·": "\\cdot", "⋅": "\\cdot", "∘": "\\circ", "±": "\\pm", "∓": "\\mp", "−": "-", "∗": "*", "⊕": "\\oplus", "⊗": "\\otimes",
  "→": "\\to", "←": "\\leftarrow", "↔": "\\leftrightarrow", "⇒": "\\Rightarrow", "⇐": "\\Leftarrow", "⇔": "\\Leftrightarrow", "↦": "\\mapsto", "⟶": "\\longrightarrow",
  "∞": "\\infty", "∂": "\\partial", "∇": "\\nabla", "∀": "\\forall", "∃": "\\exists", "∄": "\\nexists", "¬": "\\neg", "∧": "\\wedge", "∨": "\\vee",
  "∈": "\\in", "∉": "\\notin", "∋": "\\ni", "⊂": "\\subset", "⊃": "\\supset", "⊆": "\\subseteq", "⊇": "\\supseteq", "∪": "\\cup", "∩": "\\cap", "∅": "\\emptyset", "∖": "\\setminus",
  "…": "\\ldots", "⋯": "\\cdots", "⋮": "\\vdots", "⋱": "\\ddots", "′": "'", "″": "''", "‴": "'''", "°": "^\\circ", "ℏ": "\\hbar", "ℓ": "\\ell", "ℜ": "\\Re", "ℑ": "\\Im",
  "ℝ": "\\mathbb{R}", "ℕ": "\\mathbb{N}", "ℤ": "\\mathbb{Z}", "ℚ": "\\mathbb{Q}", "ℂ": "\\mathbb{C}", "⟨": "\\langle", "⟩": "\\rangle", "〈": "\\langle", "〉": "\\rangle",
  "⌊": "\\lfloor", "⌋": "\\rfloor", "⌈": "\\lceil", "⌉": "\\rceil", "∣": "\\mid", "‖": "\\|", "⊥": "\\perp", "∥": "\\parallel", "∠": "\\angle", "△": "\\triangle",
  "{": "\\{", "}": "\\}", "#": "\\#", "%": "\\%", "&": "\\&", "$": "\\$", "_": "\\_", "~": "\\sim", "\\": "\\backslash",
  "⁡": "", "⁢": "", "⁣": "", "⁤": "",
};

const FUNCTIONS = new Set(["sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh", "coth", "log", "ln", "lg", "exp", "lim", "liminf", "limsup", "max", "min", "sup", "inf", "det", "dim", "ker", "deg", "gcd", "arg", "hom", "Pr"]);
/** Operators whose under/over scripts are limits: `\sum_{i}^{n}` rather than `\underset`. */
const BIG = new Set(["\\sum", "\\prod", "\\coprod", "\\int", "\\iint", "\\iiint", "\\oint", "\\bigcup", "\\bigcap", "\\lim", "\\max", "\\min", "\\sup", "\\inf", "\\liminf", "\\limsup"]);
const ACCENTS: Record<string, string> = { "^": "\\hat", "ˆ": "\\hat", "̂": "\\hat", "¯": "\\overline", "‾": "\\overline", "_": "\\overline", "̅": "\\overline", "→": "\\vec", "⃗": "\\vec", "~": "\\tilde", "˜": "\\tilde", "̃": "\\tilde", "˙": "\\dot", "̇": "\\dot", "¨": "\\ddot", "̈": "\\ddot", "⏞": "\\overbrace", "︷": "\\overbrace" };
const UNDER_ACCENTS: Record<string, string> = { "_": "\\underline", "¯": "\\underline", "‾": "\\underline", "̲": "\\underline", "⏟": "\\underbrace", "︸": "\\underbrace" };
const TEX_ENCODINGS = /^(application\/x-tex|application\/x-latex|text\/x-tex|tex|latex)$/i;

/** A TeX annotation sometimes keeps its own $…$ or \(…\): the caller adds the delimiters. */
const stripDelimiters = (s: string) => s.replace(/^\$\$([\s\S]*)\$\$$|^\$([\s\S]*)\$$|^\\\(([\s\S]*)\\\)$|^\\\[([\s\S]*)\\\]$/, (_m, a, b, c, d) => (a ?? b ?? c ?? d).trim());

const textOf = (n: MathNode | string): string => (typeof n === "string" ? n : n.children.map(textOf).join(""));
const elements = (n: MathNode) => n.children.filter((c): c is MathNode => typeof c !== "string");

/** Text for \text{…}: only what would otherwise mean something to TeX is escaped. */
const texText = (s: string) => s.replace(/[\\{}$&#^_%~]/g, (c) => ({ "\\": "\\textbackslash{}", "~": "\\textasciitilde{}", "^": "\\textasciicircum{}" })[c] ?? `\\${c}`);

function symbols(s: string) {
  return [...s].map((c) => SYMBOLS[c] ?? c).join("");
}

function identifier(raw: string) {
  const s = raw.trim();
  if (!s) return "";
  if (FUNCTIONS.has(s)) return `\\${s}`;
  if ([...s].length === 1) return symbols(s);
  // A multi-letter name: upright, as MathML shows it.
  return /^[A-Za-z]+$/.test(s) ? `\\mathrm{${s}}` : symbols(s);
}

function operator(raw: string) {
  const s = raw.trim();
  if (FUNCTIONS.has(s)) return `\\${s}`;
  return symbols(s);
}

/** Wraps a converted piece so it can take scripts or be an argument. */
const group = (s: string) => `{${s}}`;

function row(children: MathNode[]): string {
  let out = "";
  for (const c of children) {
    const piece = convert(c);
    if (!piece) continue;
    // A command followed by a letter would run into it (\alpha x, not \alphax).
    out += /\\[A-Za-z]+$/.test(out) && /^[A-Za-z]/.test(piece) ? ` ${piece}` : piece;
  }
  return out;
}

function arity(n: MathNode, count: number) {
  const kids = elements(n);
  if (kids.length !== count) throw new Unsupported(`<${n.name}> needs ${count} children`);
  return kids;
}

function convert(n: MathNode): string {
  switch (n.name) {
    case "math":
    case "mrow":
    case "mstyle":
    case "mpadded":
    case "merror":
    case "maction":
      return n.name === "maction" ? convert(elements(n)[0] ?? { name: "mrow", attrs: {}, children: [] }) : row(elements(n));
    case "semantics": {
      const tex = elements(n).find((c) => c.name === "annotation" && TEX_ENCODINGS.test(c.attrs.encoding ?? ""));
      if (tex) return stripDelimiters(textOf(tex).trim());
      const first = elements(n).find((c) => c.name !== "annotation" && c.name !== "annotation-xml");
      return first ? convert(first) : "";
    }
    case "annotation":
    case "annotation-xml":
    case "none":
    case "mprescripts":
      return "";
    case "mi":
      return identifier(textOf(n));
    case "mn":
      return textOf(n).trim();
    case "mo":
      return operator(textOf(n));
    case "mtext": {
      const t = textOf(n);
      return t.trim() ? `\\text{${texText(t)}}` : t ? "\\ " : "";
    }
    case "ms":
      return `\\text{"${texText(textOf(n))}"}`;
    case "mspace":
      return "\\,";
    case "mphantom":
      return `\\phantom{${row(elements(n))}}`;
    case "msup": {
      const [a, b] = arity(n, 2);
      return `${group(convert(a))}^${group(convert(b))}`;
    }
    case "msub": {
      const [a, b] = arity(n, 2);
      return `${group(convert(a))}_${group(convert(b))}`;
    }
    case "msubsup": {
      const [a, b, c] = arity(n, 3);
      return `${group(convert(a))}_${group(convert(b))}^${group(convert(c))}`;
    }
    case "mfrac": {
      const [a, b] = arity(n, 2);
      return /^0(\D|$)/.test(n.attrs.linethickness ?? "") ? `\\genfrac{}{}{0pt}{}{${convert(a)}}{${convert(b)}}` : `\\frac{${convert(a)}}{${convert(b)}}`;
    }
    case "msqrt":
      return `\\sqrt{${row(elements(n))}}`;
    case "mroot": {
      const [a, b] = arity(n, 2);
      return `\\sqrt[${convert(b)}]{${convert(a)}}`;
    }
    case "mover":
    case "munder":
    case "munderover": {
      const kids = arity(n, n.name === "munderover" ? 3 : 2);
      const base = convert(kids[0]);
      if (n.name === "mover") {
        const mark = textOf(kids[1]).trim();
        if (kids[1].name === "mo" && ACCENTS[mark]) return `${ACCENTS[mark]}{${base}}`;
        return BIG.has(base) ? `${base}^${group(convert(kids[1]))}` : `\\overset{${convert(kids[1])}}{${base}}`;
      }
      if (n.name === "munder") {
        const mark = textOf(kids[1]).trim();
        if (kids[1].name === "mo" && UNDER_ACCENTS[mark]) return `${UNDER_ACCENTS[mark]}{${base}}`;
        return BIG.has(base) ? `${base}_${group(convert(kids[1]))}` : `\\underset{${convert(kids[1])}}{${base}}`;
      }
      return BIG.has(base)
        ? `${base}_${group(convert(kids[1]))}^${group(convert(kids[2]))}`
        : `\\overset{${convert(kids[2])}}{\\underset{${convert(kids[1])}}{${base}}}`;
    }
    case "mmultiscripts": {
      const kids = elements(n);
      if (!kids.length) throw new Unsupported("empty <mmultiscripts>");
      const pre = kids.findIndex((k) => k.name === "mprescripts");
      const post = kids.slice(1, pre < 0 ? undefined : pre);
      const before = pre < 0 ? [] : kids.slice(pre + 1);
      const scripts = (list: MathNode[]) => {
        let s = "";
        for (let i = 0; i + 1 < list.length; i += 2) s += `_${group(convert(list[i]))}^${group(convert(list[i + 1]))}`;
        return s;
      };
      return `${before.length ? `{}${scripts(before)}` : ""}${group(convert(kids[0]))}${scripts(post)}`;
    }
    case "mfenced": {
      const open = n.attrs.open ?? "(", close = n.attrs.close ?? ")";
      const seps = (n.attrs.separators ?? ",").replace(/\s/g, "");
      const kids = elements(n).map(convert);
      const body = kids.map((k, i) => (i ? (seps[Math.min(i - 1, seps.length - 1)] ?? "") : "") + k).join("");
      return `${symbols(open)}${body}${symbols(close)}`;
    }
    case "menclose": {
      const body = row(elements(n));
      const notation = n.attrs.notation ?? "longdiv";
      if (/box|roundedbox/.test(notation)) return `\\boxed{${body}}`;
      if (/updiagonalstrike|downdiagonalstrike|horizontalstrike/.test(notation)) return `\\cancel{${body}}`;
      if (/top/.test(notation)) return `\\overline{${body}}`;
      if (/bottom/.test(notation)) return `\\underline{${body}}`;
      return body;
    }
    case "mtable": {
      const rows = elements(n).map((r) => {
        if (r.name !== "mtr" && r.name !== "mlabeledtr") throw new Unsupported(`<${r.name}> in a table`);
        const cells = elements(r).slice(r.name === "mlabeledtr" ? 1 : 0);
        return cells.map((c) => (c.name === "mtd" ? row(elements(c)) : convert(c))).join(" & ");
      });
      return `\\begin{matrix}${rows.join(" \\\\ ")}\\end{matrix}`;
    }
    default:
      throw new Unsupported(`<${n.name}> isn't supported`);
  }
}

/**
 * A `<math>` element as LaTeX on one line, or null when it holds something this can't convert
 * (the caller then uses `mathFallback`).
 */
export function mathmlToLatex(math: MathNode): string | null {
  try {
    const latex = convert(math).replace(/\s+/g, " ").trim();
    return latex || null;
  } catch (e) {
    if (e instanceof Unsupported) return null;
    throw e;
  }
}

/** Readable text for an equation that couldn't be converted: its alttext, else its characters. */
export function mathFallback(math: MathNode): string {
  const alt = math.attrs.alttext?.trim();
  if (alt) return alt;
  const strip = (n: MathNode | string): string =>
    typeof n === "string" ? n : n.name === "annotation" || n.name === "annotation-xml" ? "" : n.children.map(strip).join(n.name === "mrow" || n.name === "math" ? "" : " ");
  return strip(math).replace(/\s+/g, " ").trim();
}
