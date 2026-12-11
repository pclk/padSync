// Figures the AI made from the course's documents (bridge/visual-compiler.ts): a reply carries each
// as a ```padsync-figure block of JSON naming a PNG among its chat job's returned files. The chat shows
// them as figure cards (chat/FigureCard.tsx); nothing in the block is ever rendered as markup.

export const FIGURE_FENCE = "padsync-figure";

export interface ChatFigure {
  title: string;
  /** "visual/<sha256>.png", a result file of the turn's job. */
  image: string;
  width?: number;
  height?: number;
  cite?: string;
}

const fence = new RegExp("\\n?```" + FIGURE_FENCE + "[^\\n]*\\n([\\s\\S]*?)(?:\\n```[ \\t]*(?=\\n|$)|$)", "g");

/** The reply without its figure blocks, and the figures they describe (malformed ones dropped). */
export function splitFigures(output: string): { text: string; figures: ChatFigure[] } {
  if (!output.includes("```" + FIGURE_FENCE)) return { text: output, figures: [] };
  const figures: ChatFigure[] = [];
  const text = output.replace(fence, (_m, body: string) => {
    try {
      const f = JSON.parse(body) as Partial<ChatFigure>;
      if (typeof f.image === "string" && /^visual\/[0-9a-f]{64}\.png$/.test(f.image)) {
        figures.push({
          title: typeof f.title === "string" ? f.title.slice(0, 120) : "Figure",
          image: f.image,
          ...(typeof f.width === "number" && f.width > 0 ? { width: f.width } : {}),
          ...(typeof f.height === "number" && f.height > 0 ? { height: f.height } : {}),
          ...(typeof f.cite === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(f.cite) ? { cite: f.cite } : {}),
        });
      }
    } catch {
      // Still streaming, or not JSON: nothing to show.
    }
    return "";
  });
  return { text: text.trim(), figures };
}
