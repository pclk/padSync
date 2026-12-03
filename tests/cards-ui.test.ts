import { describe, expect, it } from "vitest";
import { cardsChatIntro, cardSnippet, formatCardsBadge } from "@/components/cards/format";

describe("Cards badge formatting", () => {
  it("formats due and new counts clearly as 'N due · M new'", () => {
    expect(formatCardsBadge({ due: 4, fresh: 10 })).toBe("4 due · 10 new");
    expect(formatCardsBadge({ due: 0, fresh: 5 })).toBe("0 due · 5 new");
    expect(formatCardsBadge({ due: 3, fresh: 0 })).toBe("3 due · 0 new");
  });

  it("hides the badge when nothing is waiting or counts are absent", () => {
    expect(formatCardsBadge({ due: 0, fresh: 0 })).toBeNull();
    expect(formatCardsBadge(null)).toBeNull();
    expect(formatCardsBadge(undefined)).toBeNull();
  });
});

describe("Browse card plain-text snippets", () => {
  it("strips Markdown formatting and LaTeX delimiters while keeping readable content", () => {
    expect(cardSnippet("**Theorem**: For $x > 0$, *always* true.")).toBe("Theorem: For x > 0, always true.");
    expect(cardSnippet("$$E = mc^2$$")).toBe("E = mc^2");
    expect(cardSnippet("What is `O(n log n)` for $\\frac{a}{b} \\implies c$?")).toBe("What is O(n log n) for a/b ⇒ c?");
    expect(cardSnippet("When $f(n) = \\Theta(n^{\\log_b a})$")).toBe("When f(n) = Θ(n^log_b a)");
    expect(cardSnippet("{{c1::**Bayes' rule**::hint}} gives $P(A|B)$")).toBe("[Bayes' rule] gives P(A|B)");
    expect(cardSnippet("## Heading\n> A [link](https://example.com) with _emphasis_ and foo_bar")).toBe("Heading A link with emphasis and foo_bar");
  });

  it("returns a fallback for empty cards", () => {
    expect(cardSnippet("")).toBe("(empty card)");
    expect(cardSnippet("   \n  ")).toBe("(empty card)");
  });
});

describe("Cards chat suggestions", () => {
  it("includes notebook-only suggestions only when a notebook is picked", () => {
    const withNb = cardsChatIntro(true);
    expect(withNb.suggestions).toContain("Propose cards from this notebook");
    expect(withNb.suggestions).toContain("Make cards from my gaps and misconceptions");

    const allCards = cardsChatIntro(false);
    expect(allCards.suggestions).not.toContain("Propose cards from this notebook");
    expect(allCards.suggestions).not.toContain("Make cards from my gaps and misconceptions");
    expect(allCards.suggestions).toContain("Is this card ambiguous?");
    expect(allCards.suggestions).toContain("Merge cards that ask the same thing");
  });
});
