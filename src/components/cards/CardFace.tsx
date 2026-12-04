"use client";

import { useMemo } from "react";
import { clozeText } from "@/lib/cards";
import { sanitizeHtml } from "@/lib/html-page";
import { renderInline, renderMarkdown } from "@/lib/markdown";
import type { CardData } from "@/lib/types";
import { openCitation, parseAnchor } from "@/lib/citations";
import { writePosition } from "@/lib/position";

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
      {revealed && card.mistakeRef && <MistakeWork card={card} />}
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

/** The handwriting a card was made from (FT-018), and a link back to its page while it's there. */
export function MistakeWork({ card }: { card: CardData }) {
  const m = card.mistakeRef!;
  return (
    <figure className="rounded-lg border border-slate-200 bg-white p-2" data-mistake-work>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={m.cropSrc} alt="Your working" className="max-h-64 w-auto max-w-full" />
      <figcaption className="mt-1 text-xs text-slate-500">
        Your working ·{" "}
        <a className="underline" href={`/notebook?id=${encodeURIComponent(m.notebookId)}`} onClick={() => writePosition(m.notebookId, { sectionId: m.sectionId, offsetY: Math.max(0, m.box.minY - 80) })}>open the page</a>
      </figcaption>
    </figure>
  );
}
