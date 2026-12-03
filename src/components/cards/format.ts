/** Formats the Cards button badge ("N due · M new"), or null when nothing is waiting today. */
export function formatCardsBadge(counts: { due: number; fresh: number } | null | undefined): string | null {
  if (!counts || counts.due + counts.fresh <= 0) return null;
  return `${counts.due} due · ${counts.fresh} new`;
}

/** Chat intro and suggestions: notebook-only prompts appear only when a specific notebook is picked. */
export function cardsChatIntro(hasNotebook: boolean): { text: string; suggestions: string[] } {
  if (hasNotebook) {
    return {
      text: "Ask about the card on screen or all of them. Changes come back for you to review before they're saved.",
      suggestions: [
        "Propose cards from this notebook",
        "Make cards from my gaps and misconceptions",
        "Is this card ambiguous?",
        "Merge cards that ask the same thing",
      ],
    };
  }
  return {
    text: "Ask about the card on screen or all of them. Pick a notebook above to propose new cards from its notes. Changes come back for you to review before they're saved.",
    suggestions: [
      "Is this card ambiguous?",
      "Merge cards that ask the same thing",
    ],
  };
}

function cleanMath(expr: string): string {
  return expr
    .replace(/\\(?:text|mathrm|mathbf|mathit|mathcal|mathbb|operatorname)\{([^{}]*)\}/g, "$1")
    .replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, "$1/$2")
    .replace(/\\sqrt\{([^{}]*)\}/g, "√($1)")
    .replace(/\\(log|ln|lg|sin|cos|tan|lim|min|max|det|dim|ker|exp|mod)(?![A-Za-z])/g, "$1")
    .replace(/\\Theta(?![A-Za-z])/g, "Θ")
    .replace(/\\Omega(?![A-Za-z])/g, "Ω")
    .replace(/\\Sigma(?![A-Za-z])/g, "Σ")
    .replace(/\\Delta(?![A-Za-z])/g, "Δ")
    .replace(/\\alpha(?![A-Za-z])/g, "α")
    .replace(/\\beta(?![A-Za-z])/g, "β")
    .replace(/\\gamma(?![A-Za-z])/g, "γ")
    .replace(/\\delta(?![A-Za-z])/g, "δ")
    .replace(/\\theta(?![A-Za-z])/g, "θ")
    .replace(/\\lambda(?![A-Za-z])/g, "λ")
    .replace(/\\mu(?![A-Za-z])/g, "μ")
    .replace(/\\pi(?![A-Za-z])/g, "π")
    .replace(/\\sigma(?![A-Za-z])/g, "σ")
    .replace(/\\phi(?![A-Za-z])/g, "φ")
    .replace(/\\omega(?![A-Za-z])/g, "ω")
    .replace(/\\sum(?![A-Za-z])/g, "∑")
    .replace(/\\int(?![A-Za-z])/g, "∫")
    .replace(/\\implies(?![A-Za-z])/g, "⇒")
    .replace(/\\iff(?![A-Za-z])/g, "⇔")
    .replace(/\\(?:to|rightarrow)(?![A-Za-z])/g, "→")
    .replace(/\\leftarrow(?![A-Za-z])/g, "←")
    .replace(/\\(?:leq|le)(?![A-Za-z])/g, "≤")
    .replace(/\\(?:geq|ge)(?![A-Za-z])/g, "≥")
    .replace(/\\(?:neq|ne)(?![A-Za-z])/g, "≠")
    .replace(/\\approx(?![A-Za-z])/g, "≈")
    .replace(/\\times(?![A-Za-z])/g, "×")
    .replace(/\\cdot(?![A-Za-z])/g, "·")
    .replace(/\\pm(?![A-Za-z])/g, "±")
    .replace(/\\infty(?![A-Za-z])/g, "∞")
    .replace(/\\(?:left|right)(?![A-Za-z])/g, "")
    .replace(/\\[,;:!]/g, " ")
    .replace(/([_^])\{([^{}]+)\}/g, "$1$2");
}

/** Plain-text preview of a card's front for the Browse list (strips Markdown, LaTeX delimiters, and HTML). */
export function cardSnippet(front: string): string {
  const s = front
    .replace(/\{\{c\d+::([\s\S]*?)(?:::[\s\S]*?)?\}\}/g, "[$1]")
    .replace(/<svg[\s\S]*?<\/svg>/gi, "[diagram]")
    .replace(/<[^>]+>/g, " ")
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\$\$([\s\S]*?)\$\$/g, (_, m: string) => cleanMath(m))
    .replace(/\\\[([\s\S]*?)\\\]/g, (_, m: string) => cleanMath(m))
    .replace(/\$(?!\s)([^$\n]+?)(?<!\s)\$/g, (_, m: string) => cleanMath(m))
    .replace(/\\\(([\s\S]*?)\\\)/g, (_, m: string) => cleanMath(m))
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/\*\*([\s\S]*?)\*\*/g, "$1")
    .replace(/__([\s\S]*?)__/g, "$1")
    .replace(/~~([\s\S]*?)~~/g, "$1")
    .replace(/(^|[\s([{"'])\*([^*\n]+?)\*(?=[\s)\]}"'.,:;!?]|$)/g, "$1$2")
    .replace(/(^|[\s([{"'])_([^_\n]+?)_(?=[\s)\]}"'.,:;!?]|$)/g, "$1$2")
    .replace(/\*\*|\$\$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return s || "(empty card)";
}
