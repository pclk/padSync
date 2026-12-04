"use client";

import { useMemo } from "react";
import { clozeText } from "@/lib/cards";
import { sanitizeHtml } from "@/lib/html-page";
import { renderInline, renderMarkdown } from "@/lib/markdown";
import type { CardData } from "@/lib/types";
import { openCitation, parseAnchor } from "@/lib/citations";

/** Card text as Markdown + LaTeX, sanitised like padSync HTML pages (SVG allowed, no scripts). */
export function CardText({ text, className = "" }: { text: string; className?: string }) {
  const html = useMemo(() => sanitizeHtml(renderMarkdown(text)), [text]);
  return <div className={`prose-pad card-text ${className}`} dangerouslySetInnerHTML={{ __html: html }} />;
}

/** A cloze card's text with number `n` (every number if null) blanked: `[…]` (or `[hint]`) until revealed, then the answer. */
export function ClozeText({ text, n, revealed }: { text: string; n: number | null; revealed: boolean }) {
  const html = useMemo(() => {
    const { src, blanks } = clozeText(text, n);
    return sanitizeHtml(
      renderMarkdown(src).replace(/\uE000(\d+)\uE001/g, (_, i) => {
        const b = blanks[Number(i)];
        if (!b) return "";
        return revealed ? `<span class="card-cloze revealed">${renderInline(b.answer)}</span>` : `<span class="card-cloze">[${b.hint ? renderInline(b.hint) : "…"}]</span>`;
      }),
    );
  }, [text, n, revealed]);
  return <div className="prose-pad card-text" dangerouslySetInnerHTML={{ __html: html }} />;
}

/**
 * One side of a card as it is asked: the front (a cloze card's text with number `n` blanked), and
 * once `revealed`, the answer under a rule.
 */
export function CardFace({ card, n, revealed }: { card: CardData; n: number; revealed: boolean }) {
  const cloze = card.type === "cloze";
  return (
    <div className="space-y-4">
      {cloze ? <ClozeText text={card.front} n={n} revealed={revealed} /> : <CardText text={card.front} />}
      {revealed && (cloze ? !!card.back.trim() : true) && (
        <>
          <hr className="border-slate-200" />
          <CardText text={card.back || "_(no answer written)_"} />
        </>
      )}
      {revealed && card.source?.quote && (
        <blockquote className="border-l-2 border-slate-200 pl-3 text-sm text-slate-500">
          {card.source.quote}
          {card.source.anchor && parseAnchor(card.source.anchor) ? (
            <button type="button" className="citation-chip mt-1" data-cite-kind={card.source.anchor.kind} onClick={(e) => { e.stopPropagation(); openCitation(parseAnchor(card.source!.anchor)!, "card"); }}>
              {card.source.cite || card.source.anchor.label}
            </button>
          ) : card.source.cite && <span className="mt-1 block text-xs">— {card.source.cite}</span>}
        </blockquote>
      )}
    </div>
  );
}
