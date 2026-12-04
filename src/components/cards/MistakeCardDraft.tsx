"use client";
import { useLiveQuery } from "dexie-react-hooks";
import { useRef, useState } from "react";
import { cardRow } from "@/lib/cards";
import { approveCard, discardDraft, keepDraft } from "@/lib/mistake-cards";
import type { CardEntity } from "@/lib/types";
import { Dialog } from "../Dialog";
import { CardText, MistakeWork } from "./CardFace";

/**
 * The card drafted from a lassoed mistake (FT-018), to edit before it goes anywhere: Approve adds it
 * to review (once, however often it's pressed), Save keeps it in the Approve queue, Discard drops it.
 * While the AI drafts it, it says so; closing then leaves the draft to arrive in the Approve queue.
 */
export function MistakeCardDraft({ id, onClose }: { id: string; onClose(): void }) {
  const card = useLiveQuery(() => cardRow(id) as Promise<CardEntity | undefined>, [id]);
  const [edits, setEdits] = useState<{ front?: string; back?: string; why?: string }>({});
  const [busy, setBusy] = useState(false);
  const pressed = useRef(false);
  if (card === undefined) return null;
  const drafting = !!card?.data.drafting;
  const front = edits.front ?? card?.data.front ?? "", back = edits.back ?? card?.data.back ?? "", why = edits.why ?? card?.data.why ?? "";
  const act = async (f: () => Promise<unknown>) => {
    if (pressed.current) return;
    pressed.current = true;
    setBusy(true);
    try { await f(); onClose(); } finally { pressed.current = false; setBusy(false); }
  };
  const changed = { front, back, ...(why ? { why } : {}) };
  return (
    <Dialog title="Card from your mistake" size="max-w-xl" onClose={onClose} onSubmit={() => void act(() => approveCard(id, changed))}>
      {!card || card.deleted ? <p className="mt-3 text-sm text-slate-600">This draft was discarded.</p> : (
        <div className="mt-3 space-y-3 text-sm" data-mistake-draft={drafting ? "drafting" : "ready"}>
          {card.data.mistakeRef && <MistakeWork card={card.data} />}
          {drafting ? <p role="status" className="text-slate-600">Drafting the card from your working… You can close this: it&apos;ll wait in Cards → Approve.</p> : (
            <>
              {!!card.data.warnings?.length && <p className="text-amber-700">{card.data.warnings.join(" ")}</p>}
              <label className="block"><span className="font-medium text-slate-700">Front</span>
                <textarea className="field mt-1 min-h-20 w-full font-mono text-sm" aria-label="Front" value={front} onChange={(e) => setEdits({ ...edits, front: e.target.value })} /></label>
              <label className="block"><span className="font-medium text-slate-700">Back</span>
                <textarea className="field mt-1 min-h-20 w-full font-mono text-sm" aria-label="Back" value={back} onChange={(e) => setEdits({ ...edits, back: e.target.value })} /></label>
              <label className="block"><span className="font-medium text-slate-700">What it tests</span>
                <input className="field mt-1 w-full" aria-label="What it tests" value={why} onChange={(e) => setEdits({ ...edits, why: e.target.value })} /></label>
              <details className="rounded-lg bg-slate-50 p-2"><summary className="cursor-pointer text-slate-600">Preview</summary><div className="mt-2 space-y-2"><CardText text={front} /><hr className="border-slate-200" /><CardText text={back} /></div></details>
            </>
          )}
        </div>
      )}
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        {card && !card.deleted && <button type="button" className="btn btn-ghost text-rose-700" disabled={busy} onClick={() => void act(() => discardDraft(id))}>Discard</button>}
        {card && !card.deleted && !drafting && <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => void act(() => keepDraft(id, changed))}>Save to Approve queue</button>}
        {card && !card.deleted && !drafting ? <button type="submit" className="btn btn-primary" disabled={busy || !front.trim() || !back.trim()}>Approve &amp; add to review</button>
          : <button type="button" className="btn btn-secondary" onClick={onClose}>Close</button>}
      </div>
    </Dialog>
  );
}
