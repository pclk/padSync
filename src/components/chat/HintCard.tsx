"use client";
import { useMemo, useState } from "react";
import { renderChatMarkdown } from "@/lib/markdown";
import type { HintLadder } from "@/lib/hints";
import { Icon } from "../Icons";

const KIND = { question: "Question", nudge: "Nudge", next_step: "Next step" } as const;

/**
 * A hint ladder (FT-031): the first hint only; each further one when you ask for it, so more help
 * is always your choice, and none of what's further up is on the page until then.
 */
export function HintCard({ ladder }: { ladder: HintLadder }) {
  const [shown, setShown] = useState(1);
  const [stopped, setStopped] = useState(false);
  const visible = ladder.steps.slice(0, shown);
  const html = useMemo(() => visible.map((s) => renderChatMarkdown(s.prompt)), [visible]);
  const more = ladder.steps.length - shown;
  return (
    <div className="mt-2 space-y-2 rounded-xl border border-amber-200 bg-amber-50/60 p-3 text-sm" data-hint-card data-hints-shown={shown} data-hints-total={ladder.steps.length}>
      <p className="flex items-center gap-1.5 font-medium text-amber-900"><Icon name="bulb" /> Hint{ladder.steps.length > 1 ? ` ${shown} of ${ladder.steps.length}` : ""}</p>
      {ladder.groundedIn && <p className="text-xs text-amber-800">From your section: {ladder.groundedIn}</p>}
      <ol className="space-y-2">
        {visible.map((s, i) => (
          <li key={s.level} className="rounded-lg bg-white/80 p-2" data-hint-level={s.level}>
            <span className="mr-1 text-xs font-medium uppercase tracking-wide text-amber-700">{KIND[s.kind]}</span>
            <span className="prose-pad chat-prose inline" dangerouslySetInnerHTML={{ __html: html[i] }} />
          </li>
        ))}
      </ol>
      {more > 0 && !stopped && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShown(shown + 1)}>Next hint ({shown + 1} of {ladder.steps.length})</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setStopped(true)}>Stop — I&apos;ll try from here</button>
        </div>
      )}
      {stopped && more > 0 && <button type="button" className="text-xs text-amber-800 underline" onClick={() => setStopped(false)}>More hints are here if you want them</button>}
    </div>
  );
}
