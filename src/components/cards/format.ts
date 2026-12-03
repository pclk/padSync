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
    .replace(/\\implies\b/g, "⇒")
    .replace(/\\iff\b/g, "⇔")
    .replace(/\\(?:to|rightarrow)\b/g, "→")
    .replace(/\\leftarrow\b/g, "←")
    .replace(/\\(?:leq|le)\b/g, "≤")
    .replace(/\\(?:geq|ge)\b/g, "≥")
    .replace(/\\(?:neq|ne)\b/g, "≠")
    .replace(/\\approx\b/g, "≈")
    .replace(/\\times\b/g, "×")
    .replace(/\\cdot\b/g, "·")
    .replace(/\\pm\b/g, "±")
    .replace(/\\infty\b/g, "∞")
    .replace(/\\(?:left|right)\b/g, "")
    .replace(/\\[,;:!]/g, " ");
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
